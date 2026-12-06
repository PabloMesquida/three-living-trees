import * as THREE from 'three/webgpu'
import { buildTreeAsset } from './tree/TreeAsset.js'
import { TreeSway } from './tree/TreeSway.js'
import { loadTreeScene } from './tree/loadTree.js'
import { BranchRig } from './rig/BranchRig.js'
import { BoneState } from './rig/BoneState.js'
import { generateAnchors, orientAnchors } from './anchors/AnchorSet.js'
import { GroundMap } from './leaves/GroundMap.js'
import { LeafSimulation, spontaneousChance } from './leaves/LeafSimulation.js'
import { LeafRenderer } from './leaves/LeafRenderer.js'
import { checkLeafTextures, createLeafTextureArray, leafTextureAspect, loadLeafTextures } from './leaves/leafTextures.js'
import { assignVariants } from './leaves/textureVariants.js'
import { PointerInteraction } from './interaction/PointerInteraction.js'
import { Pushers } from './interaction/Pushers.js'
import { ROLE_STATIC } from './tree/TreeAsset.js'

/**
 * A tree whose leaves grow on its branches, come loose, fall with gravity and
 * wind, and grow back. Rigged trees sway when the pointer shakes them; static
 * trees (no bones) sway in the wind, in the vertex shader, and the pointer
 * pushes them too.
 *
 *     const tree = await LeafTree.create(renderer, { url: './models/tree.glb' })
 *     scene.add(tree.object)
 *     tree.enablePointer(canvas, camera) // optional
 *
 *     renderer.setAnimationLoop(() =>
 *     {
 *         tree.update(timer.getDelta())
 *         renderer.render(scene, camera)
 *     })
 *
 * The leaves hang from `tree.object` (the tree's root) but live in world
 * space, so the tree can be moved, rotated and scaled like any other object.
 *
 * Needs a WebGPURenderer running on WebGPU: the leaves are simulated in
 * compute shaders and there is no WebGL path.
 */

export const DEFAULT_PARAMS = {
    // Tree
    treeMotion: true, // the pointer can push the branches (rigged) or the whole tree (static)
    motionStrength: 1,
    sway: 1, // static trees: wind sway, 0 = still, 1 = the crown leans about 3 % of the tree height
    swaySpeed: 1, // static trees: 1 = normal, 2 = twice as fast

    // Leaves
    leafCount: 5000, // leaves shown, from 0 to the capacity
    leafFall: true,
    spontaneousFall: 0, // 0..1: leaves falling on their own, from one at a time (low) to all together (1)
    regeneration: true,
    detachProbability: 0.25, // chance per decision tick for a leaf whose branch shakes past its grip
    detachThreshold: 0.5, // branch shake (rad/s) under which no leaf lets go; static trees: bending rate of the sway
    gripVariation: 0.5, // each leaf needs between 1x and (1 + this)x the threshold
    gravity: 4,
    windStrength: 0.6,
    windAngle: 20, // degrees around Y, 0 = +X: falling leaves and the sway of static trees
    growDuration: 1.5,
    leafSize: 0.17, // relative to a 3.6 m tree: the leaves scale with the tree
    leafColor: '#4f7a3a', // built-in leaf only (no textures): any THREE.Color value
    leafCurve: 0.15, // how far the tip bends, as a fraction of the leaf's height; 0 = flat, and cheaper

    // Low poly leaves: opaque geometry, no texture, no transparency (see leaves/LeafRenderer.js)
    lowPolyRatio: 0, // 0..1, share of the leaves drawn low poly; 0 = all textured, exactly as without it
    lowPolyShape: 'pine', // 'pine' (sprig of needles) or 'broadleaf' (oval, toothed leaf)
    lowPolyStemColor: '#5a4030', // their stem or petiole; the blade takes the mean color of the leaf's texture

    // Leaf orientation (sampled anchors), see orientAnchors() in anchors/AnchorSet.js
    leafAngle: 40, // degrees from the branch axis: 0 = along the branch, 90 = straight out
    leafAngleVariation: 12,
    leafRoll: 0, // degrees around the leaf's own axis
    leafRollVariation: 25,
    leafUpward: 0.2, // 0..1, bend towards the sky

    // Debug views
    showAnchors: false,
    stateColors: false
}

const MAX_DELTA = 1 / 30
const DEFAULT_CAPACITY = 10000
const DEFAULT_GROUND_RESOLUTION = 512
const GROUND_REACH = 3 // of the tree's height: how far the wind carries a falling leaf, more or less

const _scale = new THREE.Vector3()
const _ground = new THREE.Vector3()

const warnedRenderers = new WeakSet()

/**
 * The leaves use alphaToCoverage, so their edges write an alpha below 1 to the
 * canvas. With WebGPURenderer's default (alpha: true, a premultiplied canvas)
 * the page shows through those pixels as thin lines. Once per renderer: a
 * forest would repeat it for every tree.
 */
function warnAboutCanvasAlpha(renderer)
{
    if(renderer.alpha !== true || warnedRenderers.has(renderer)) return
    warnedRenderers.add(renderer)

    console.warn('[tree] El renderer usa alpha: true (su valor por defecto): el fondo de la página se ve a través de los bordes de las hojas, como líneas finas. Créalo con new WebGPURenderer({ alpha: false }), salvo que quieras el canvas transparente.')
}

export class LeafTree
{
    /**
     * Options (all optional except `url` or `object`):
     *
     *   url            GLB to load
     *   object         an Object3D already loaded (e.g. a node of a bigger GLB), instead of url
     *   textures       1 to 5 leaf textures, [{ url | texture, weight, name }]: PNG or WebP
     *                  with alpha, stem at the bottom centre, any proportion (each leaf
     *                  takes its texture's width / height). A `texture` must be loaded and
     *                  is used as it is (set its colorSpace to SRGBColorSpace). None, or [],
     *                  draws a built-in leaf shape colored by params.leafColor
     *   count          leaves shown at the start (default 5000)
     *   capacity       most leaves the GPU buffers hold, the top of leafCount (default 10000)
     *   seed           same seed, same tree: anchors, textures, rig tuning, sway phase (default 1)
     *   wind           rigged trees: also sway in the wind like a static tree (default false).
     *                  For a tree with a few branch bones (to shake) on a still trunk: leaves
     *                  then grow as on a static tree, by branchRadius, on every bone
     *   branchRadius   static trees, and rigged ones with wind: thickest branch (metres)
     *                  that carries leaves (default: automatic)
     *   groundY        world height where leaves land (default: the base of the tree). With
     *                  `ground`, nothing falls lower than this (default: no limit)
     *   ground         a mesh or a list of them, placed in the scene, to land on instead of
     *                  a single height: terrain, steps, rocks. Read once, see setGround()
     *   groundResolution  cells per side of the ground's height map (default 512)
     *   castShadow     tree and leaves cast shadows (default true)
     *   receiveShadow  tree and leaves receive shadows (default true)
     *   params         initial values for DEFAULT_PARAMS
     */
    static async create(renderer, options = {})
    {
        const { url, object } = options
        if(Boolean(url) === Boolean(object))
            throw new Error('LeafTree.create necesita `url` (un GLB) o `object` (un Object3D ya cargado), uno de los dos.')

        await renderer.init()
        if(renderer.backend?.isWebGPUBackend !== true)
            throw new Error('LeafTree necesita un WebGPURenderer funcionando con WebGPU: las hojas se simulan en compute shaders y no hay modo WebGL.')
        warnAboutCanvasAlpha(renderer)

        const textureList = checkLeafTextures(options.textures)
        const [root, textures] = await Promise.all([
            object ?? loadTreeScene(url),
            loadLeafTextures(textureList, renderer)
        ])

        return new this(renderer, root, { ...options, textures: textureList, loadedTextures: textures, source: url ?? object.name ?? 'Object3D' })
    }

    /**
     * Use LeafTree.create(): it loads what this needs and checks the renderer.
     */
    constructor(renderer, root, options)
    {
        const {
            textures,
            loadedTextures,
            source,
            count = DEFAULT_PARAMS.leafCount,
            capacity = Math.max(count, DEFAULT_CAPACITY),
            seed = 1,
            branchRadius = null,
            wind = false,
            groundY = null,
            ground = null,
            groundResolution = DEFAULT_GROUND_RESOLUTION,
            castShadow = true,
            receiveShadow = true,
            params = {}
        } = options

        this.renderer = renderer
        this.object = root
        this.groundY = groundY
        this.wind = wind
        this.pointer = null
        this.pushers = null
        this.textures = loadedTextures
        this.ownTextures = textures.map((entry) => typeof entry !== 'object' || !entry.texture)
        const aspects = loadedTextures.map(leafTextureAspect)

        // Tree -> anchors -> rig -> particles
        const asset = this.createAsset(root, source, options)
        this.asset = asset

        for(const mesh of asset.meshes)
        {
            mesh.castShadow = castShadow
            mesh.receiveShadow = receiveShadow
        }

        // Anchors for the full capacity. They are independent random samples,
        // so the first N of them are an even spread too: showing fewer leaves
        // just shows a prefix. Explicit anchors fix the capacity instead.
        this.anchors = this.createAnchors(asset, capacity, seed, branchRadius)

        this.params = { ...DEFAULT_PARAMS, leafCount: count, ...params }
        this.params.leafCount = Math.min(this.params.leafCount, this.anchors.count / this.treeCount)

        this.rig = new BranchRig(asset, seed)
        this.boneState = new BoneState(asset, this.rig)

        // A static tree sways in its vertex shader instead: bark and leaves share the displacement.
        // With `wind`, a rigged tree does both: its bones bend the branches and the wind
        // moves everything on top, as one smooth field, so nothing comes apart at a joint
        this.sway = null
        if(!asset.rigged || wind)
        {
            this.sway = this.createSway(seed)
            this.sway.applyToMeshes(renderer, asset.meshes)
        }
        this.pushTarget = this.createPushTarget()

        this.groundMap = null
        if(ground !== null)
        {
            this.groundMap = new GroundMap(groundResolution)
            this.setGround(ground)
        }

        this.simulation = new LeafSimulation(renderer, this.anchors, this.boneState, seed, this.sway, this.groundMap)

        this.variants = assignVariants(this.anchors.count, textures, seed)
        const textureArray = createLeafTextureArray(renderer, loadedTextures)
        this.leafRenderer = new LeafRenderer(this.simulation, this.boneState, loadedTextures, this.variants, aspects, this.sway, this.treeCount > 1, textureArray)
        this.leafRenderer.leaves.castShadow = castShadow
        this.leafRenderer.leaves.receiveShadow = receiveShadow
        this.object.add(this.leafRenderer.leaves, this.leafRenderer.anchors)

        this.orientationKey = ''
        this.apply()
    }

    // LeafForest replaces these three
    createAsset(root, source)
    {
        return buildTreeAsset(root, source)
    }

    createAnchors(asset, capacity, seed, branchRadius)
    {
        return generateAnchors(asset, Math.max(1, Math.round(capacity)), seed, { branchRadius, byThickness: this.wind })
    }

    /**
     * What the pointer and the pushers push: the rig, the sway, or in a rigged
     * tree with wind both, by bone. A branch bone goes to the rig; a still bone
     * (the trunk and what hangs from it) to the sway, which moves the crown.
     */
    createPushTarget()
    {
        const { asset, rig, sway } = this
        if(!asset.rigged) return sway
        if(sway === null) return rig

        return {
            clearPush()
            {
                rig.clearPush()
                sway.clearPush()
            },
            applyPush(boneIndex, point, force, duration = 0)
            {
                (asset.roles[boneIndex] === ROLE_STATIC ? sway : rig).applyPush(boneIndex, point, force, duration)
            }
        }
    }

    createSway(seed)
    {
        return new TreeSway(seed)
    }

    /**
     * Read the ground again, e.g. after it moved or the tree went somewhere else.
     * It needs a tree created with `ground`: the shaders are built for it.
     */
    setGround(ground)
    {
        if(this.groundMap === null)
            throw new Error('setGround necesita un árbol creado con la opción `ground`.')

        this.groundMap.bake(Array.isArray(ground) ? ground : [ground], this.groundRegion(), this.groundY)
    }

    /** The part of the ground that leaves can reach, in world XZ: a few tree heights around. */
    groundRegion()
    {
        const { asset, object } = this

        object.updateWorldMatrix(true, false)
        const base = object.localToWorld(_ground.copy(asset.base))
        const reach = asset.height * (object.getWorldScale(_scale).y / asset.rootScale) * GROUND_REACH

        return new THREE.Box2(new THREE.Vector2(base.x - reach, base.z - reach), new THREE.Vector2(base.x + reach, base.z + reach))
    }

    /** How many trees share these leaves: LeafForest has several. */
    get treeCount()
    {
        return 1
    }

    /** True when the tree has an armature and its branches can move. */
    get rigged()
    {
        return this.asset.rigged
    }

    /** The box that holds the tree at rest, in world space, measured like `asset.height`. */
    get bounds()
    {
        this.object.updateWorldMatrix(true, false)
        return this.asset.localBounds.clone().applyMatrix4(this.object.matrixWorld)
    }

    /** The most leaves each tree can show (the top of params.leafCount). */
    get capacity()
    {
        return this.simulation.capacity / this.treeCount
    }

    /** Lines describing what was found in the tree, for the console. */
    get report()
    {
        // With wind, a still trunk is the point (the wind moves it), so its warning goes
        const report = this.wind ? this.asset.report.filter((line) => !line.includes('"trunk"')) : this.asset.report
        return [...report, ...(this.wind ? ['Huesos y viento: las ramas con hueso se sacuden y todo se mece con el viento'] : []), ...(this.sway?.report ?? []), `Anclajes: ${this.anchors.count}, ${this.anchors.source}`]
    }

    /**
     * Change parameters (any key of DEFAULT_PARAMS) and apply them at once.
     */
    set(changes)
    {
        Object.assign(this.params, changes)
        this.apply()
    }

    /**
     * Push this.params to the rig, the GPU uniforms and the debug views. Call
     * it after editing this.params directly (set() already does).
     */
    apply()
    {
        const { params, simulation, leafRenderer, rig } = this

        // Leaf orientation: rebuilt only when one of its parameters changed
        const orientation = {
            angle: params.leafAngle,
            angleVariation: params.leafAngleVariation,
            roll: params.leafRoll,
            rollVariation: params.leafRollVariation,
            upward: params.leafUpward
        }
        const key = JSON.stringify(orientation)
        if(key !== this.orientationKey && orientAnchors(this.anchors, orientation))
            simulation.setAnchorQuaternions(this.anchors.quaternion)
        this.orientationKey = key

        simulation.setActiveCount(params.leafCount * this.treeCount)
        leafRenderer.anchors.count = simulation.count

        rig.enabled = params.treeMotion
        rig.strength = params.motionStrength

        const u = simulation.uniforms
        const angle = THREE.MathUtils.degToRad(params.windAngle)

        if(this.sway !== null)
        {
            this.sway.enabled = params.treeMotion
            this.sway.strength = params.motionStrength
            this.sway.setWind(angle, params.sway, params.swaySpeed)
        }

        u.fallEnabled.value = params.leafFall ? 1 : 0
        u.regenEnabled.value = params.regeneration ? 1 : 0
        u.detachProbability.value = params.detachProbability
        u.detachThreshold.value = params.detachThreshold
        u.gripSpread.value = params.gripVariation
        u.spontaneousChance.value = spontaneousChance(params.spontaneousFall)
        u.gravity.value = params.gravity
        u.wind.value.set(Math.cos(angle), 0, -Math.sin(angle)).multiplyScalar(params.windStrength)
        u.growDuration.value = params.growDuration

        leafRenderer.uniforms.stateColors.value = params.stateColors ? 1 : 0
        leafRenderer.uniforms.color.value.set(params.leafColor)
        leafRenderer.setCurve(params.leafCurve)
        leafRenderer.anchors.visible = params.showAnchors

        leafRenderer.uniforms.stemColor.value.set(params.lowPolyStemColor)
        leafRenderer.setLowPolyShape(params.lowPolyShape)
        this.drawLeaves()

        this.updatePlacement()
    }

    /**
     * Which leaves each mesh draws: all the active ones, split between the
     * textured and the low poly mesh by params.lowPolyRatio. LeafForest
     * chooses them per tree instead.
     */
    drawLeaves()
    {
        this.leafRenderer.draw(this.lowPolyRatio)
    }

    /** params.lowPolyRatio, between 0 and 1. */
    get lowPolyRatio()
    {
        const ratio = Number(this.params.lowPolyRatio)
        return Number.isFinite(ratio) ? Math.min(Math.max(ratio, 0), 1) : 0
    }

    /**
     * Leaf size, ground height and sway follow the tree wherever it is placed.
     */
    updatePlacement()
    {
        const { asset, object } = this

        object.getWorldScale(_scale)
        const scale = _scale.y / asset.rootScale
        const base = object.localToWorld(_ground.copy(asset.base))

        this.leafRenderer.uniforms.size.value = this.params.leafSize * (asset.height / 3.6) * scale
        this.simulation.uniforms.leafSize.value = this.leafRenderer.uniforms.size.value
        this.simulation.uniforms.groundY.value = this.groundY ?? base.y
        if(this.sway !== null) this.sway.setPlacement(base, asset.height * scale)
    }

    /**
     * Let the pointer shake the tree: the branches of a rigged tree, the
     * whole crown of a static one (a push that decays on its own). Call it
     * once; it returns the PointerInteraction.
     */
    enablePointer(canvas, camera)
    {
        this.disablePointer()
        this.pointer = new PointerInteraction(canvas, camera, this.asset, this.pushTarget)
        return this.pointer
    }

    disablePointer()
    {
        if(this.pointer === null) return
        this.pointer.dispose()
        this.pointer = null
    }

    /**
     * Let an object push the tree as it moves through it, e.g. a character:
     * a vertical capsule from the object's position up to `height`, `radius`
     * wide. In a rigged tree it shakes the branch bones it touches (and they
     * may drop leaves); in a static one, it pushes the crown. Its velocity
     * comes from how it moves between frames, so one standing still pushes
     * nothing. `strength` scales its pushes (default 1, like the pointer).
     * Adding the same object again updates its options.
     */
    addPusher(object, { radius, height, strength } = {})
    {
        if(this.pushers === null) this.pushers = new Pushers(this)
        this.pushers.add(object, { radius, height, strength })
    }

    removePusher(object)
    {
        this.pushers?.remove(object)
    }

    /**
     * Advance one frame: pointer, rig or sway, then the leaves. Call it
     * before rendering. deltaTime in seconds; long frames are clamped.
     */
    update(deltaTime)
    {
        const delta = Math.min(Math.max(deltaTime, 0), MAX_DELTA)

        // Pushes last one frame: the pointer and the pushers set them again
        this.pushTarget.clearPush()
        if(this.pointer !== null) this.pointer.update(delta)
        if(this.pushers !== null) this.pushers.update(delta)
        this.rig.update(delta)
        if(this.sway !== null) this.sway.update(delta)
        this.updatePlacement()
        this.simulation.step(delta)
    }

    /** A push on every branch at once (rigged tree) and on the whole crown (static tree, or rigged with wind). */
    shakeAll(strength)
    {
        if(this.asset.rigged) this.rig.shakeAll(strength)
        if(this.sway !== null) this.sway.shakeAll(strength)
    }

    /** Every branch back at rest and every leaf back on its anchor. */
    reset()
    {
        this.rig.reset()
        if(this.sway !== null) this.sway.reset()
        this.simulation.reset()
    }

    /**
     * Leaves per state, read back from the GPU: { attached, falling, growing, total }.
     * Asynchronous and a frame or two late: for debug displays, not every frame.
     */
    readCounts()
    {
        return this.simulation.readCounts()
    }

    /**
     * Free what the tree created. The tree's own meshes stay in the scene graph
     * (they belong to the GLB or to the object that was passed in), with their
     * own materials back.
     */
    dispose()
    {
        this.disablePointer()
        if(this.sway !== null) this.sway.dispose()
        this.object.remove(this.leafRenderer.leaves, this.leafRenderer.anchors)
        this.leafRenderer.dispose() // and removes the low poly leaves, if any
        this.simulation.dispose()
        this.groundMap?.dispose()
        this.textures.forEach((texture, index) =>
        {
            if(this.ownTextures[index]) texture.dispose()
        })
    }
}
