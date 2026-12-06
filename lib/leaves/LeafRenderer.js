import * as THREE from 'three/webgpu'
import { Fn, PI, attribute, dFdx, dFdy, dot, float, hash, instanceIndex, instancedArray, instancedBufferAttribute, int, log2, max, min, mix, normalLocal, normalize, positionLocal, select, sin, smoothstep, texture, uint, uniform, uv, vec2, vec3, vec4 } from 'three/tsl'
import { createBoneNodes, quatRotate } from '../utils/tsl.js'
import { leafTextureColor, leafTextureSize } from './leafTextures.js'
import { LOW_POLY_SHAPES } from './lowPolyLeaves.js'

/**
 * Draws the leaves and, for debugging, the anchors.
 *
 * Leaves: one instanced Mesh (a plane, subdivided when it curves) for all the
 * particles. The vertex shader only reads what the simulation wrote: world
 * position, scale, orientation and whether it has landed. It knows nothing
 * about bones.
 * With textures, each leaf shows one of them, chosen once per leaf and passed
 * as a per-instance attribute: one material and one draw call for all of them.
 * The leaf is as tall as its size and as wide as its texture's proportion says
 * (width / height of the image), so textures of any shape can be mixed.
 * Without textures, the leaf shape is drawn from the plane's uv instead.
 *
 * A share of the leaves can be drawn as low poly geometry instead (see
 * draw()): opaque, with no texture to sample and no pixel to discard, in a
 * second Mesh and draw call, made the first time it is needed. Which leaves
 * is fixed per leaf (lowPolyKeys), so a higher share only adds leaves to it.
 *
 * A forest draws only some of its leaves, chosen per tree; a tree with low
 * poly leaves splits them between the two meshes. Then each instance says
 * which leaf it is, and how much bigger to draw it, in a `leafDraw` attribute,
 * one list per mesh (see draw()). Everything per leaf goes by that leaf's
 * index. A single tree with no low poly leaves draws them all in order, as
 * instances, without a list.
 *
 * Anchors: instanced sprites placed at bone matrix * anchor, straight from the
 * bone uniforms (plus the sway of a static tree). They show where a leaf will
 * regrow even while it is away.
 *
 * Both work in world space, so they can hang anywhere in the scene graph (the
 * library puts them under the tree's root): their own world matrix is locked
 * to the identity and never inherits a parent's transform.
 */

// Leaf textures: alpha gained per mipmap level, so thin leaves seen from afar
// or edge-on keep their coverage instead of averaging out below alphaTest.
// Higher values fill distant crowns too much
const MIP_ALPHA_SCALE = 0.12

// Built-in leaf, in plane units (the plane is 0.6 wide and 1 tall, stem at the bottom centre)
const BUILT_IN_ASPECT = 0.6
const BLADE_START = 0.1 // where the stem becomes the blade
const BLADE_END = 0.98 // tip
const BLADE_HALF_WIDTH = 0.19 // at its widest, about a third of the way up
const EDGE = 0.012 // soft edge, for alphaToCoverage
const STEM_HALF_WIDTH = 0.011

// Curved leaf: enough to bend along the leaf and to fold it across its midrib,
// at 12 triangles against the 2 of a flat one
const CURVE_COLUMNS = 2
const CURVE_ROWS = 3

// Per-leaf tint of the built-in and the low poly leaves: a little brighter or
// darker, some a touch yellower. Its mean, by which the low poly leaves divide
// it, so on average they keep the color of their texture
const TINT_YELLOW = [1.2, 1.08, 0.55]
const TINT_BRIGHTNESS = [0.82, 1.12]
const TINT_YELLOWING = 0.3
const TINT_MEAN = TINT_YELLOW.map((channel) => (1 + (channel - 1) * TINT_YELLOWING * 0.5) * (TINT_BRIGHTNESS[0] + TINT_BRIGHTNESS[1]) * 0.5)

// Which leaves are low poly: a fixed hash of the leaf index
const LOW_POLY_SALT = 0x5bd1e995

const lockToWorld = (object) =>
{
    object.matrixAutoUpdate = false
    object.matrixWorldAutoUpdate = false
    object.matrix.identity()
    object.matrixWorld.identity()
    return object
}

/**
 * A unit plane whose origin is the bottom edge: the leaf grows out of its
 * anchor. Its width and curve are set per leaf in the vertex shader.
 */
const createLeafPlane = (columns, rows) => new THREE.PlaneGeometry(1, 1, columns, rows).translate(0, 0.5, 0)

/** [leaf index, scale] per instance, for the leaves of one mesh. */
const createDrawList = (capacity) => new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2).setUsage(THREE.DynamicDrawUsage)

/** A number in [0, 1) per leaf index, always the same (an integer hash, murmur3's finalizer). */
function lowPolyKey(index)
{
    let h = (index + LOW_POLY_SALT) >>> 0
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
    h ^= h >>> 16
    return (h >>> 0) / 4294967296
}

export class LeafRenderer
{
    /**
     * `aspects`: width / height of each texture. `sway`: a static tree's
     * TreeSway, for the anchor view (null when rigged). `drawList`: true when
     * the leaves are always drawn from a list (a forest), instead of all of
     * them in order while there are no low poly leaves. `textureArray`: the
     * textures as one array texture (createLeafTextureArray), or null to
     * sample them one by one. The renderer disposes it.
     */
    constructor(simulation, boneState, textures, variants, aspects, sway = null, drawList = false, textureArray = null)
    {
        this.simulation = simulation
        this.textures = textures
        this.textureArray = textureArray
        this.variants = variants
        this.aspects = aspects
        this.sway = sway

        this.uniforms = {
            size: uniform(0.17),
            stateColors: uniform(0),
            color: uniform(new THREE.Color(0x4f7a3a)), // built-in leaf, and low poly leaves without textures
            curve: uniform(0),
            stemColor: uniform(new THREE.Color(0x5a4030)), // low poly leaves
            lowPolyAspect: uniform(LOW_POLY_SHAPES.pine.aspect),
            stemShare: uniform(0), // of the low poly shape's area, and of its color: see lowPolyGeometry()
            stemWeight: uniform(0)
        }

        this.flatGeometry = createLeafPlane(1, 1)
        this.curvedGeometry = createLeafPlane(CURVE_COLUMNS, CURVE_ROWS)

        // What each mesh draws, when it goes by a list: see draw()
        this.lists = { textured: null, lowPoly: null }
        this.alwaysListed = drawList
        this.listedVariant = null
        this.lowPolyKeys = null

        // The textured leaves of a single tree start without a list: exactly as
        // they were before low poly leaves existed. The list goes in another
        // material, made when they need it
        this.directMaterial = drawList ? null : this.createLeafMaterial(this.directSource())
        this.listedMaterial = drawList ? this.createLeafMaterial(this.listedSource(this.textureList())) : null

        this.leaves = lockToWorld(this.createLeaves(this.directMaterial ?? this.listedMaterial))
        this.anchors = lockToWorld(this.createAnchors(simulation, boneState, sway))

        // Made the first time some leaves are low poly
        this.lowPolyLeaves = null
        this.lowPolyGeometries = {}
        this.lowPolyShape = 'pine'
    }

    /**
     * How far the leaves bend, as a fraction of their height. At 0 the
     * textured ones use the flat plane, so a scene that doesn't need the curve
     * doesn't pay for it. The low poly shapes bend in the shader either way.
     */
    setCurve(curve)
    {
        this.uniforms.curve.value = curve
        this.leaves.geometry = curve > 0 ? this.curvedGeometry : this.flatGeometry
    }

    /** The low poly shape, a key of LOW_POLY_SHAPES: 'pine' or 'broadleaf'. */
    setLowPolyShape(name)
    {
        if(!(name in LOW_POLY_SHAPES))
        {
            console.warn(`[leaves] lowPolyShape "${name}" no existe; se usa "pine". Formas: ${Object.keys(LOW_POLY_SHAPES).join(', ')}.`)
            name = 'pine'
        }

        this.lowPolyShape = name
        this.uniforms.lowPolyAspect.value = LOW_POLY_SHAPES[name].aspect
        if(this.lowPolyLeaves !== null) this.lowPolyLeaves.geometry = this.lowPolyGeometry(name)
    }

    /**
     * Choose what each mesh draws. `ratio`: the share of leaves drawn low poly,
     * 0 to 1. `entries(add)`: calls add(leaf, scale) for each leaf to draw (a
     * forest's choice); without it, every active leaf at its own size.
     *
     * With no low poly leaves and no forest, the textured mesh draws every
     * leaf in order, with no list. Otherwise both lists are rebuilt here, on
     * the CPU: call it when the share, the leaf count or the forest's choice
     * changes, not every frame. A mesh with nothing to draw is hidden.
     */
    draw(ratio, entries = null)
    {
        const { simulation } = this

        if(ratio <= 0 && !this.alwaysListed)
        {
            this.leaves.material = this.directMaterial
            this.leaves.count = simulation.count
            this.leaves.visible = true
            if(this.lowPolyLeaves !== null) this.lowPolyLeaves.visible = false
            return
        }

        if(this.lists.textured === null) this.lists.textured = this.textureList()
        if(this.listedMaterial === null) this.listedMaterial = this.createLeafMaterial(this.listedSource(this.lists.textured))
        if(ratio > 0 && this.lowPolyLeaves === null) this.lowPolyLeaves = lockToWorld(this.createLowPolyLeaves())

        const textured = this.lists.textured.array
        const lowPoly = this.lists.lowPoly?.array
        const keys = ratio > 0 ? this.keys() : null
        let texturedCount = 0
        let lowPolyCount = 0

        const add = (leaf, scale) =>
        {
            if(keys !== null && keys[leaf] < ratio)
            {
                lowPoly[lowPolyCount * 2] = leaf
                lowPoly[lowPolyCount * 2 + 1] = scale
                lowPolyCount++
            }
            else
            {
                textured[texturedCount * 2] = leaf
                textured[texturedCount * 2 + 1] = scale
                texturedCount++
            }
        }

        if(entries !== null) entries(add)
        else for(let i = 0; i < simulation.count; i++) add(i, 1)

        this.leaves.material = this.listedMaterial
        this.leaves.count = texturedCount
        this.leaves.visible = texturedCount > 0
        this.uploadList(this.lists.textured, texturedCount)

        if(this.lowPolyLeaves !== null)
        {
            this.lowPolyLeaves.count = lowPolyCount
            this.lowPolyLeaves.visible = lowPolyCount > 0
            this.uploadList(this.lists.lowPoly, lowPolyCount)
        }
    }

    /** Send the first `count` entries of a list to the GPU. */
    uploadList(list, count)
    {
        list.clearUpdateRanges()
        list.addUpdateRange(0, Math.max(count, 1) * 2)
        list.needsUpdate = true
    }

    /** lowPolyKeys, made once: leaf `i` is low poly when keys[i] < ratio. */
    keys()
    {
        if(this.lowPolyKeys === null)
        {
            this.lowPolyKeys = new Float32Array(this.simulation.capacity)
            for(let i = 0; i < this.lowPolyKeys.length; i++) this.lowPolyKeys[i] = lowPolyKey(i)
        }

        return this.lowPolyKeys
    }

    dispose()
    {
        this.flatGeometry.dispose()
        this.curvedGeometry.dispose()
        this.directMaterial?.dispose()
        this.listedMaterial?.dispose()
        this.textureArray?.dispose()
        this.anchors.material.dispose() // a Sprite's geometry is shared by every sprite: not ours to dispose

        if(this.lowPolyLeaves !== null)
        {
            this.lowPolyLeaves.removeFromParent()
            this.lowPolyLeaves.material.dispose()
            for(const geometry of Object.values(this.lowPolyGeometries)) geometry.dispose()
        }
    }

    /**
     * Where each instance takes its leaf from. Direct: instance i is leaf i,
     * with its texture in a per-instance attribute. Listed: a list says which
     * leaf, and the texture of each leaf comes from a buffer, by that index.
     */
    directSource()
    {
        const { textures, variants } = this
        return {
            index: instanceIndex,
            scale: float(1),
            variant: textures.length > 1 ? instancedBufferAttribute(new THREE.InstancedBufferAttribute(new Float32Array(variants), 1)) : null
        }
    }

    listedSource(list)
    {
        const index = uint(attribute('leafDraw', 'vec2').x)

        // One buffer of textures per leaf, shared by both listed materials
        if(this.textures.length > 1 && this.listedVariant === null)
            this.listedVariant = instancedArray(new Float32Array(this.variants), 'float')

        return {
            index,
            scale: attribute('leafDraw', 'vec2').y,
            variant: this.listedVariant === null ? null : this.listedVariant.element(index).toVertexStage(),
            list
        }
    }

    /** The textured leaves' list, on both of their geometries. */
    textureList()
    {
        const list = createDrawList(this.simulation.capacity)
        this.flatGeometry.setAttribute('leafDraw', list)
        this.curvedGeometry.setAttribute('leafDraw', list)
        this.lists.textured = list
        return list
    }

    createLeaves(material)
    {
        const mesh = new THREE.Mesh(this.flatGeometry, material)
        mesh.name = 'leaves'
        mesh.count = this.simulation.count
        mesh.frustumCulled = false // positions only exist on the GPU

        return mesh
    }

    createLeafMaterial(source)
    {
        const { simulation, textures, aspects } = this
        const u = this.uniforms

        const aspect = textures.length > 0 ? this.selectVariant(aspects.map((value) => float(value)), source.variant) : float(BUILT_IN_ASPECT)

        // alphaToCoverage keeps the thin needles visible from afar, where
        // mipmapping averages their alpha below any fixed cutout threshold
        const material = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide, alphaToCoverage: true })
        material.positionNode = this.createPosition(source, aspect, false)

        const leafColor = textures.length > 0 ? this.createTextureColor(textures, source) : this.createLeafShape(source)

        // The alpha travels in colorNode so the shadow pass sees it too, and the
        // mask cuts the shadow to the shape of the leaf instead of its rectangle
        material.colorNode = vec4(mix(leafColor.rgb, this.createStateColor(source), u.stateColors), leafColor.a)
        material.alphaTest = 0.5
        material.maskShadowNode = leafColor.a.greaterThan(0.5)

        return material
    }

    /**
     * Leaf space to world, per vertex: width, curve, size, rotation and
     * position, from what the simulation wrote for this leaf.
     *
     * `folded`: the geometry has its own z and normals (the low poly shapes),
     * so the curve is added to them instead of replacing them. The bent normal
     * is the geometry's plus the slope of the curve, both as (-dz/dx, -dz/dy, 1)
     * of their surfaces: on the plane, that is the slope alone.
     */
    createPosition(source, aspect, folded)
    {
        const { simulation, sway } = this
        const u = this.uniforms
        const { index } = source

        return Fn(() =>
        {
            const position = simulation.position.element(index)
            const orientation = simulation.orientation.element(index)

            // Width: the proportion of the leaf's texture or shape. Then the scale: global
            // size (the height), a fixed per-leaf variation, and the life-cycle scale
            positionLocal.mulAssign(vec3(aspect, 1, 1))

            // Curve, in leaf units: the normal comes from the same surface
            const curve = this.createCurveAmount(orientation, simulation.state.element(index).z, index)
            const x = positionLocal.x
            const y = positionLocal.y
            if(folded)
            {
                const slope = vec3(curve.mul(x).mul(-8), curve.mul(y).mul(-2), 0)
                positionLocal.z.addAssign(curve.mul(y.mul(y).add(x.mul(x).mul(4))))
                normalLocal.assign(normalize(normalLocal.add(slope.mul(normalLocal.z))))
            }
            else
            {
                positionLocal.z.assign(curve.mul(y.mul(y).add(x.mul(x).mul(4))))
                normalLocal.assign(normalize(vec3(curve.mul(x).mul(-8), curve.mul(y).mul(-2), 1)))
            }

            const variation = mix(0.75, 1.25, hash(index.add(9176)))
            const treeScale = sway === null ? float(1) : sway.leafScale(simulation.anchorData.element(index).w)
            positionLocal.mulAssign(u.size.mul(treeScale).mul(source.scale).mul(variation).mul(position.w))

            // Rotation, applied to the normal too so the shading follows
            positionLocal.assign(quatRotate(orientation, positionLocal))
            normalLocal.assign(quatRotate(orientation, normalLocal))

            // Translation
            positionLocal.addAssign(position.xyz)

            return positionLocal
        })()
    }

    /** Debug view: one flat color per state. */
    createStateColor(source)
    {
        const state = this.simulation.state.element(source.index).x
        const stateColor = select(
            state.lessThan(0.5),
            vec3(0.25, 0.75, 0.2),
            select(state.lessThan(1.5), vec3(1, 0.5, 0.05), vec3(0.2, 0.75, 1))
        )
        return stateColor.toVertexStage()
    }

    /**
     * How far this leaf bends along its normal (+Z), with its sign. The tip and
     * edges bend towards the ground whichever face looks up, so the sign follows
     * the face. It fades through 0 when the leaf stands on edge, instead of
     * flipping: a tumbling leaf flexes rather than pops.
     *
     * Landed leaves lie with +Z up and bend upwards: they keep their curve, resting
     * on the stem and midrib, and no part of them goes under the ground.
     */
    createCurveAmount(orientation, landed, index)
    {
        // World height of the leaf's +Z: the matrix element (1, 2) of the quaternion
        const faceUp = orientation.y.mul(orientation.z).sub(orientation.w.mul(orientation.x)).mul(2)
        const droop = faceUp.mul(3).clamp(-1, 1).negate()
        const direction = select(landed.greaterThan(0.5), float(1), droop)
        const variation = mix(0.6, 1.4, hash(index.add(3163)))

        return this.uniforms.curve.mul(variation).mul(direction)
    }

    /**
     * Color and alpha from the leaf textures, the leaf's own one.
     *
     * A small or edge-on leaf is sampled from a coarse mipmap, where thin
     * needles average out to a low alpha and alphaTest drops the whole leaf
     * (leaves on the ground vanish when seen from low down). So the alpha is
     * raised with the mipmap level the GPU is reading: unchanged up close,
     * x1.5 four levels down. The level comes from how many texels one pixel
     * spans along each screen axis, as the GPU works it out, taking the
     * texture's anisotropic filtering into account.
     *
     * With an array texture the leaf reads only its own layer; otherwise every
     * texture is read and the leaf's own selected.
     */
    createTextureColor(textures, source)
    {
        const array = this.textureArray
        const color = array !== null
            ? texture(array, uv()).depth(source.variant.add(0.5).toInt())
            : this.selectVariant(textures.map((map) => texture(map, uv())), source.variant)
        const size = array !== null
            ? vec2(array.image.width, array.image.height)
            : this.selectVariant(textures.map((map, index) => vec2(...leafTextureSize(map, index))), source.variant)
        const anisotropy = array !== null
            ? float(Math.max(array.anisotropy, 1))
            : this.selectVariant(textures.map((map) => float(Math.max(map.anisotropy, 1))), source.variant)

        const texels = uv().mul(size)
        const dx = dFdx(texels)
        const dy = dFdy(texels)
        const major = max(dot(dx, dx), dot(dy, dy)).sqrt()
        const minor = min(dot(dx, dx), dot(dy, dy)).sqrt().max(1e-6)
        const footprint = major.div(min(major.div(minor), anisotropy))
        const level = log2(footprint.max(1e-6)).max(0)

        return vec4(color.rgb, color.a.mul(level.mul(MIP_ALPHA_SCALE).add(1)).min(1))
    }

    /**
     * The leaf's own value out of one per texture: its color and alpha (every
     * texture is sampled and the leaf's own selected: a select, not a branch,
     * keeps the sampling in uniform control flow) or its proportion. With one
     * texture there is nothing to select.
     */
    selectVariant(values, variant)
    {
        if(values.length === 1) return values[0]

        let value = values[values.length - 1]
        for(let i = values.length - 2; i >= 0; i--)
            value = select(variant.lessThan(i + 0.5), values[i], value)

        return value
    }

    /** A little brighter or darker, some a touch yellower: fixed per leaf. */
    createTint(index)
    {
        const brightness = mix(TINT_BRIGHTNESS[0], TINT_BRIGHTNESS[1], hash(index.add(5381)))
        const yellowing = hash(index.add(7253)).mul(TINT_YELLOWING)
        return mix(vec3(1), vec3(...TINT_YELLOW), yellowing).mul(brightness)
    }

    /**
     * Color and alpha of the built-in leaf, with no image: a lanceolate blade
     * on a short stem, drawn from the plane's uv. One color for the whole tree
     * (uniforms.color), with a fixed per-leaf tint, a darker midrib and a
     * slightly lighter tip.
     */
    createLeafShape(source)
    {
        const u = this.uniforms

        // x: distance from the midline, y: from the stem (0) to the tip (1)
        const x = uv().x.sub(0.5).mul(BUILT_IN_ASPECT).abs()
        const y = uv().y

        // Blade: widest at about a third of its length, pointed at the tip
        const along = y.sub(BLADE_START).div(BLADE_END - BLADE_START).saturate()
        const halfWidth = sin(along.pow(0.7).mul(PI)).mul(BLADE_HALF_WIDTH)
        const blade = smoothstep(halfWidth.sub(EDGE), halfWidth, x).oneMinus()

        // Stem: a thin stalk from the anchor into the base of the blade
        const stem = smoothstep(STEM_HALF_WIDTH * 0.6, STEM_HALF_WIDTH, x).oneMinus()
            .mul(smoothstep(BLADE_START + 0.04, BLADE_START + 0.08, y).oneMinus())

        const tint = this.createTint(source.index).toVertexStage()

        const midrib = mix(0.7, 1, smoothstep(0.003, 0.012, x))
        const tip = mix(0.88, 1.06, along)

        return vec4(u.color.mul(tint).mul(midrib).mul(tip), max(blade, stem))
    }

    /**
     * The geometry of a low poly shape, made once, with the low poly list on
     * it. Its stem's share goes to the shader, to take the stem out of the
     * texture's mean color (see createLowPolyLeaves()).
     */
    lowPolyGeometry(name)
    {
        if(!(name in this.lowPolyGeometries))
        {
            const geometry = LOW_POLY_SHAPES[name].create()
            geometry.setAttribute('leafDraw', this.lists.lowPoly)
            this.lowPolyGeometries[name] = geometry
        }

        const geometry = this.lowPolyGeometries[name]
        this.uniforms.stemShare.value = geometry.userData.stemShare
        this.uniforms.stemWeight.value = geometry.userData.stemWeight

        return geometry
    }

    /**
     * The low poly leaves: opaque, double sided, with no texture, no alpha
     * test and no shadow mask, so they cast the shadow of their real shape.
     * Placed by the same vertex shader as the textured ones.
     *
     * Their color is worked out per vertex: stem or blade, darker midrib and
     * lighter tip (the geometry's leafTone), times the per-leaf tint of the
     * built-in leaf (divided by its mean). The blade takes the mean color of
     * the leaf's texture (its opaque pixels), so a dry variant stays yellow and
     * a dark one dark; without textures, params.leafColor.
     *
     * That mean has the texture's stem in it, and the shape draws its own on
     * top: so the blade is what the mean leaves once the stem's share is taken
     * out, and the whole leaf, stem and blade by their area, averages the
     * texture's color.
     */
    createLowPolyLeaves()
    {
        const u = this.uniforms
        const { textures } = this

        this.lists.lowPoly = createDrawList(this.simulation.capacity)
        const source = this.listedSource(this.lists.lowPoly)

        const material = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide })
        material.name = 'lowPolyLeaves'
        material.positionNode = this.createPosition(source, u.lowPolyAspect, true)

        // Mean color of each texture, or the leaf color if one can't be read
        const blades = textures.map((map) => uniform(leafTextureColor(map) ?? u.color.value.clone()))
        const mean = textures.length > 0 ? this.selectVariant(blades, source.variant) : u.color
        const blade = mean.sub(u.stemColor.mul(u.stemWeight)).div(u.stemShare.oneMinus()).max(0)

        const tone = attribute('leafTone', 'vec2')
        const tint = this.createTint(source.index).div(vec3(...TINT_MEAN))
        const color = mix(u.stemColor, blade.mul(tint), tone.x).mul(tone.y)

        material.colorNode = mix(color, this.createStateColor(source), u.stateColors).toVertexStage()

        const mesh = new THREE.Mesh(this.lowPolyGeometry(this.lowPolyShape), material)
        mesh.name = 'leaves_lowpoly'
        mesh.count = 0
        mesh.frustumCulled = false
        mesh.castShadow = this.leaves.castShadow
        mesh.receiveShadow = this.leaves.receiveShadow
        this.leaves.parent?.add(mesh)

        return mesh
    }

    createAnchors(simulation, boneState, sway)
    {
        const bones = createBoneNodes(boneState)

        const material = new THREE.SpriteNodeMaterial({ color: 0xff2e63, depthTest: false })
        const anchor = simulation.anchorData.element(instanceIndex)
        const rest = bones.matrices.element(int(anchor.w)).mul(vec4(anchor.xyz, 1)).xyz
        material.positionNode = sway === null ? rest : rest.add(sway.offset(rest, int(anchor.w)))
        material.scaleNode = uniform(0.03)

        const sprite = new THREE.Sprite(material)
        sprite.name = 'leaf_anchors_debug'
        sprite.count = simulation.count
        sprite.frustumCulled = false
        sprite.renderOrder = 10
        sprite.visible = false

        return sprite
    }
}
