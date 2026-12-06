/**
 * Options that need a page reload (they size the GPU buffers or build the
 * trees) come from the URL:  ?bones=0&trees=6&count=2000&maxCount=4000&seed=7
 *
 * glb       the tree to load, by default the one below
 * bones     1 keeps the armature: branches the pointer shakes, expensive.
 *           wind: the same tree with a few branch bones on a still trunk that also sways
 *           in the wind (LeafTree's `wind`), with a walker that pushes its branches.
 *           0 strips it at load (as a Blender export without armature would):
 *           a static tree that sways in the wind, cheap. A GLB without an
 *           armature is static either way (the panels say so)
 * trees     how many trees, from 1 to the limit of their kind (TREE_LIMITS)
 * count     leaves per tree when the page opens
 * maxCount  how many leaves each tree's GPU buffers hold: the most the panel slider can show
 * textures  how many of the leaf textures to use, 0 to 5: 0 shows the library's
 *           built-in leaf (no images), e.g. ?textures=0 or ?textures=1
 * lang      language of the debug panel: en (default) or es
 * lowPoly   share of the leaves drawn as low poly geometry at the start, 0 to 1
 *           (params.lowPolyRatio), e.g. ?lowPoly=0.5
 * shape     their shape: pine (default) or broadleaf (params.lowPolyShape)
 *
 * The panels change these by reloading the page with a new URL (see reloadWith()).
 * The live parameters of the trees and their leaves are the library's
 * (DEFAULT_PARAMS in lib/LeafTree.js), reached through tree.params and
 * shared by every tree.
 */
const query = new URLSearchParams(window.location.search)

const intOption = (name, fallback, min, max) =>
{
    const value = parseInt(query.get(name), 10)
    return Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback
}

// What the demo shows when the URL says nothing, and for bones=wind
const DEFAULT_GLB = './models/sapling_test12_b.glb'
const WIND_GLB = './models/bark_hybrid.glb' // the default tree, reduced to 11 branch bones (prepare_sapling_tree.py --branch-bone-rings 9)

/**
 * What each kind of tree allows. A rigged tree costs CPU every frame (its
 * spring rig, at 120 Hz) and GPU (skinning, plus a bone uniform array in
 * every leaf shader), and the pointer raycasts its skinned collider. Several
 * static trees are one LeafForest, instanced and with levels of detail.
 */
export const TREE_LIMITS = {
    rigged: { maxTrees: 6, label: 'con huesos' },
    static: { maxTrees: 500, label: 'sin huesos' }, // several are one LeafForest
    wind: { maxTrees: 12, label: 'huesos y viento' } // 11 bones each: the rig costs next to nothing
}

/** The kind of tree, the value of ?bones: 1 (rigged), 0 (static) or wind. */
export const KINDS = ['1', '0', 'wind']

/** The numbers of trees the panels offer: one by one at first, then spaced out. */
export function treeChoices(max)
{
    return [1, 2, 3, 4, 5, 6, 8, 12, 16, 24, 32, 48, 64, 100, 250, 500].filter((value) => value <= max)
}

const kind = KINDS.includes(query.get('bones')) ? query.get('bones') : '1'
const bones = kind !== '0'
const wind = kind === 'wind'
const limits = { '1': TREE_LIMITS.rigged, '0': TREE_LIMITS.static, wind: TREE_LIMITS.wind }[kind]
const trees = intOption('trees', 1, 1, limits.maxTrees)

// Leaves: per tree by default, and in total across every tree's buffers. A
// forest has room for more: most of its bark is at a low level of detail
const LEAVES_PER_SCENE = !bones && trees > 1 ? 60000 : 20000
const MAX_CAPACITY_PER_SCENE = 160000
// A round number, with the step shrinking so a big forest doesn't round down to 0
const roundDown = (value, step) => Math.floor(value / step) * step || Math.floor(value / 10) * 10 || 1
const count = intOption('count', Math.min(5000, roundDown(LEAVES_PER_SCENE / trees, 100)), 0, 200000)
const capacity = Math.min(
    Math.max(count, intOption('maxCount', Math.min(10000, roundDown(2 * LEAVES_PER_SCENE / trees, 500)), 1, 200000)),
    Math.floor(MAX_CAPACITY_PER_SCENE / trees)
)

export const options = {
    // Every setting, the counters and the profiler, unless #basic asks for the
    // small panel instead (#debug, from older links, gets the default anyway)
    debug: window.location.hash.toLowerCase() !== '#basic',
    glb: query.get('glb') || (wind ? WIND_GLB : DEFAULT_GLB),
    kind,
    bones,
    wind,
    limits,
    trees,
    count: Math.min(count, capacity),
    capacity,
    seed: intOption('seed', 1, 0, 0x7fffffff),
    textures: intOption('textures', 5, 0, 5),
    // Language of the debug panel: en (default) or es
    lang: query.get('lang') === 'es' ? 'es' : 'en',
    // The trees' starting params.lowPolyRatio and params.lowPolyShape (live in the panel)
    lowPoly: Math.min(Math.max(Number(query.get('lowPoly')) || 0, 0), 1),
    shape: query.get('shape') === 'broadleaf' ? 'broadleaf' : 'pine'
}

/**
 * Reload the page with some URL options changed, e.g. reloadWith({ trees: 4 }).
 * Leaf counts go back to their defaults, which depend on the number of trees.
 * Changing bones also drops ?glb=, back to the demo's GLB.
 */
export function reloadWith(changes)
{
    const next = new URLSearchParams(window.location.search)
    for(const [key, value] of Object.entries(changes)) next.set(key, String(value))
    // A new kind of tree means the demo's own model: a ?glb= of another file
    // may not have the armature the kind asks for
    if('bones' in changes) next.delete('glb')
    if('trees' in changes || 'bones' in changes)
    {
        next.delete('count')
        next.delete('maxCount')
    }
    window.location.search = next.toString()
}

/**
 * The demo's leaf textures (public/textures/leaves/), with how often each one
 * appears. Five conifer sprigs cut from a reference photo.
 */
export const leafTextures = [
    { name: 'variant1', weight: 30, url: './textures/leaves/leaf_variant_1.webp' }, // dark green, dense
    { name: 'variant2', weight: 25, url: './textures/leaves/leaf_variant_2.webp' }, // olive green, thin and sparse
    { name: 'variant3', weight: 20, url: './textures/leaves/leaf_variant_3.webp' }, // blue green, compact
    { name: 'variant4', weight: 15, url: './textures/leaves/leaf_variant_4.webp' }, // green and yellow, dry
    { name: 'variant5', weight: 10, url: './textures/leaves/leaf_variant_5.webp' } // grey green, cold and aged
]

/**
 * Scene settings of the demo itself (not part of the library).
 */
export const sceneParams = {
    shadows: true,
    walker: true, // bones=wind: the capsule that walks through the branches
    walkerStrength: 2 // its pushes (addPusher's strength): at 1 a walk bends the branches but drops no leaves
}
