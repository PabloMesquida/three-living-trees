import * as THREE from 'three/webgpu'

/**
 * The tree contract.
 *
 * Whatever the tree comes from (a GLB, a procedural build, a node inside a
 * bigger scene) it is a plain Object3D hierarchy scanned by buildTreeAsset().
 * Nothing downstream (rig, anchors, leaves, picking) knows where it came from.
 *
 * Two kinds of tree:
 *
 *   RIGGED   an armature drives SkinnedMeshes; the branches can sway
 *            Bones      name starts with `trunk`   -> ROLE_TRUNK  (stiff, no leaves)
 *                       name starts with `branch`  -> ROLE_BRANCH (flexible, carries leaves)
 *                       anything else              -> ROLE_STATIC (never animated)
 *            Meshes     SkinnedMesh `collider*`    -> pointer picking only, not rendered
 *                       SkinnedMesh `leaf_emitter*`-> anchor sampling only, not rendered
 *                       any other SkinnedMesh      -> rendered (+ picking / sampling when
 *                                                     no dedicated mesh exists)
 *            Anchors    Object3D `leaf_anchor*` below a bone -> explicit leaf anchor
 *
 *   STATIC   no bones at all, only plain Meshes: no rig, the tree sways in
 *            the wind in its vertex shader (see TreeSway.js), its leaves
 *            still grow, fall and regrow. The whole tree behaves as a single
 *            static "bone": the root object itself, so moving the root moves
 *            the leaves with it.
 *            Meshes     `collider*`                -> pointer picking only, not rendered
 *                       `leaf_emitter*`            -> anchor sampling only, not rendered
 *                       any other Mesh             -> rendered (+ sampling when no
 *                                                     leaf_emitter exists)
 *            Anchors    Object3D `leaf_anchor*` anywhere below the root
 */

export const ROLE_STATIC = 0
export const ROLE_TRUNK = 1
export const ROLE_BRANCH = 2

const roleFromName = (name) =>
{
    const lower = name.toLowerCase()
    if(lower.startsWith('trunk')) return ROLE_TRUNK
    if(lower.startsWith('branch')) return ROLE_BRANCH
    return ROLE_STATIC
}

// A Blender object with several materials becomes a Group holding one mesh per
// material, so the meaningful name can be one level up.
const hasPrefix = (object, prefix) =>
    object.name.toLowerCase().startsWith(prefix) ||
    (object.parent !== null && object.parent.name.toLowerCase().startsWith(prefix))

const closestBone = (object) =>
{
    let current = object.parent
    while(current !== null && current.isBone !== true) current = current.parent
    return current
}

const _vertex = new THREE.Vector3()

/**
 * A mesh's bounds at rest, in its own space. A skinned mesh is measured
 * through its bones: a file compressed with quantized positions
 * (KHR_mesh_quantization, e.g. gltf-transform meshopt) stores them in -1..1
 * and moves the real scale into the bind matrices, so its raw geometry
 * would give a tree 2 units tall.
 */
function restBounds(mesh)
{
    // Only quantized positions need it, and it costs about 50 ms for a 50 000
    // vertex tree: float positions keep the raw bounds, as they always did
    const quantized = !(mesh.geometry.attributes.position.array instanceof Float32Array)
    if(mesh.isSkinnedMesh !== true || !quantized)
    {
        if(mesh.geometry.boundingBox === null) mesh.geometry.computeBoundingBox()
        return mesh.geometry.boundingBox.clone()
    }

    // Like SkinnedMesh.computeBoundingBox(), without setting mesh.boundingBox:
    // the raycaster would then reject a branch bent out of its rest bounds
    const box = new THREE.Box3()
    const count = mesh.geometry.attributes.position.count
    for(let i = 0; i < count; i++) box.expandByPoint(mesh.getVertexPosition(i, _vertex))
    return box
}

export function buildTreeAsset(root, source)
{
    root.updateMatrixWorld(true)

    const bones = []
    const skinnedMeshes = []
    const plainMeshes = []
    const anchorNodes = []
    const report = []

    root.traverse((object) =>
    {
        if(object.isBone) bones.push(object)
        else if(object.isSkinnedMesh) skinnedMeshes.push(object)
        else if(object.isMesh) plainMeshes.push(object)
        else if(object.name.toLowerCase().startsWith('leaf_anchor')) anchorNodes.push(object)
    })

    const rigged = bones.length > 0

    if(rigged && skinnedMeshes.length === 0)
        throw new Error(`El árbol (${source}) tiene huesos pero ningún SkinnedMesh. Las mallas deben estar vinculadas al Armature con pesos (o quita el Armature para un árbol estático).`)
    if(!rigged && plainMeshes.length === 0)
        throw new Error(`El árbol (${source}) no contiene ninguna malla.`)

    // Static trees: the root stands in for the one and only bone
    const treeBones = rigged ? bones : [root]

    // traverse() is depth first, so a parent always comes before its children:
    // the rig relies on that ordering.
    const boneIndex = new Map(treeBones.map((bone, index) => [bone, index]))
    const parents = new Int16Array(treeBones.length)
    const roles = new Uint8Array(treeBones.length)

    if(rigged)
    {
        for(let i = 0; i < bones.length; i++)
        {
            const parentBone = closestBone(bones[i])
            parents[i] = parentBone === null ? -1 : boneIndex.get(parentBone)
            roles[i] = roleFromName(bones[i].name)
        }
    }
    else
    {
        parents[0] = -1
        roles[0] = ROLE_STATIC
    }

    // Explicit anchors: below a bone when rigged, anywhere when static
    const explicitAnchors = []
    for(const node of anchorNodes)
    {
        const bone = rigged ? closestBone(node) : root
        if(bone !== null) explicitAnchors.push({ node, bone })
        else report.push(`"${node.name}" ignorado: un leaf_anchor debe estar emparentado a un hueso.`)
    }

    // Mesh roles
    const meshes = rigged ? skinnedMeshes : plainMeshes
    const colliders = meshes.filter((mesh) => hasPrefix(mesh, 'collider'))
    const emitters = meshes.filter((mesh) => hasPrefix(mesh, 'leaf_emitter'))
    const rendered = meshes.filter((mesh) => !colliders.includes(mesh) && !emitters.includes(mesh))

    for(const mesh of [...colliders, ...emitters]) mesh.visible = false

    if(rigged)
    {
        for(const mesh of skinnedMeshes)
        {
            // The pose changes every frame, so the bind-pose bounds would be wrong
            // for culling and for the raycaster's early-out test.
            mesh.frustumCulled = false
            mesh.computeBoundingSphere()
            mesh.boundingSphere.radius *= 1.6

            for(const bone of mesh.skeleton.bones)
            {
                if(!boneIndex.has(bone))
                    throw new Error(`"${mesh.name}" usa el hueso "${bone.name}", que no cuelga del árbol cargado.`)
            }
        }
    }

    // Size, used to keep the rig response and the leaf size independent of the model scale
    // The same box in the root's own space (tree.bounds), so a turned tree
    // doesn't get the box of its box
    const box = new THREE.Box3()
    const localBounds = new THREE.Box3()
    const rootInverse = root.matrixWorld.clone().invert()
    for(const mesh of rendered.length > 0 ? rendered : meshes)
    {
        const bounds = restBounds(mesh)
        box.union(bounds.clone().applyMatrix4(mesh.matrixWorld))
        localBounds.union(bounds.applyMatrix4(new THREE.Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld)))
    }
    const height = Math.max(box.max.y - box.min.y, 1e-3)

    // The ground point (bottom centre of the tree) in the root's own space, so
    // the ground follows the tree wherever it is placed later
    const base = root.worldToLocal(new THREE.Vector3((box.min.x + box.max.x) * 0.5, box.min.y, (box.min.z + box.max.z) * 0.5))

    // How far the crown reaches from the trunk, in the same units as height
    const crownRadius = Math.hypot((box.max.x - box.min.x) * 0.5, (box.max.z - box.min.z) * 0.5)

    // Report
    const count = (role) => roles.reduce((sum, value) => sum + (value === role ? 1 : 0), 0)
    report.unshift(
        `Origen: ${source}`,
        rigged
            ? `Huesos: ${bones.length} (trunk ${count(ROLE_TRUNK)}, branch ${count(ROLE_BRANCH)}, estáticos ${count(ROLE_STATIC)})`
            : 'Árbol estático: sin huesos, se mece con el viento en el vertex shader',
        `Mallas: ${rendered.length} visibles, ${colliders.length} collider, ${emitters.length} leaf_emitter`,
        `Anclajes explícitos: ${explicitAnchors.length}`,
        `Altura: ${height.toFixed(2)} m, base en y=${box.min.y.toFixed(2)}`
    )
    if(rigged && count(ROLE_BRANCH) === 0)
        report.push('AVISO: ningún hueso empieza por "branch": no habrá hojas ni ramas flexibles.')
    if(rigged && count(ROLE_TRUNK) === 0)
        report.push('AVISO: ningún hueso empieza por "trunk": el tronco no se inclinará.')

    if(rigged)
    {
        const scale = new THREE.Vector3()
        for(const bone of bones)
        {
            bone.getWorldScale(scale)
            if(Math.abs(scale.x - 1) > 1e-3 || Math.abs(scale.y - 1) > 1e-3 || Math.abs(scale.z - 1) > 1e-3)
            {
                report.push(`AVISO: el hueso "${bone.name}" tiene escala ${scale.x.toFixed(3)}, ${scale.y.toFixed(3)}, ${scale.z.toFixed(3)}. Aplica la escala del Armature en Blender.`)
                break
            }
        }
    }

    return {
        source,
        root,
        rigged,
        bones: treeBones,
        boneIndex,
        parents,
        roles,
        meshes: rendered,
        pickMeshes: colliders.length > 0 ? colliders : rendered,
        emitterMeshes: emitters.length > 0 ? emitters : rendered,
        dedicatedEmitters: emitters.length > 0,
        explicitAnchors,
        height,
        crownRadius,
        groundY: box.min.y,
        localBounds, // in the root's own space
        base,
        rootScale: root.getWorldScale(new THREE.Vector3()).y,
        report
    }
}
