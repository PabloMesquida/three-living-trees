import * as THREE from 'three/webgpu'

/**
 * Low poly leaves: opaque geometry, with no texture and no transparency, for
 * the share of the leaves that params.lowPolyRatio asks for (see LeafRenderer).
 *
 * Same units as the textured plane, so the same vertex shader places them:
 * the stem at the origin, the leaf from 0 to 1 in y and 1 wide (x from -0.5
 * to 0.5), which the shader multiplies by the shape's aspect. z is free: the
 * shapes fold out of the plane a little, and the shader's curve goes on top.
 *
 * Each shape is drawn at its real width and stored divided by its aspect.
 * Attributes:
 *
 *   position, normal  the normal has the shape's own folds; the shader bends it
 *                     with the curve
 *   leafTone          x: 0 stem, 1 blade. y: brightness, darker at the midrib or
 *                     at the base of a needle and lighter towards the tip. The
 *                     blade's brightness averages 1 over its area, so a leaf
 *                     averages its color: the mean color of its texture
 *
 * Every triangle faces +Z (counter-clockwise seen from +Z), as the plane does:
 * a double-sided material flips the normal of the faces seen from behind.
 */

const UP = [0, 0, 1]

/**
 * Collects vertices and triangles in leaf units, then makes the geometry.
 */
class ShapeBuilder
{
    constructor()
    {
        this.vertices = []
        this.triangles = []
    }

    /** A vertex: position, normal, blade (0 stem, 1 blade) and brightness. Returns its index. */
    vertex(x, y, z, normal, blade, shade)
    {
        this.vertices.push({ position: [x, y, z], normal, blade, shade })
        return this.vertices.length - 1
    }

    triangle(a, b, c)
    {
        this.triangles.push([a, b, c])
    }

    /**
     * A triangle with its own three vertices and its flat normal, facing +Z:
     * `points` are [x, y, z, shade], all on the blade or all on the stem.
     */
    flat(points, blade)
    {
        const [a, b, c] = points.map(([x, y, z]) => new THREE.Vector3(x, y, z))
        const normal = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize()
        if(normal.z < 0) normal.negate()

        const [i, j, k] = points.map(([x, y, z, shade]) => this.vertex(x, y, z, normal.toArray(), blade, shade))
        this.triangle(i, j, k)
    }

    build(aspect)
    {
        const { vertices, triangles } = this

        // Counter-clockwise from +Z, and the blade's mean brightness (by area) at 1
        let area = 0
        let shade = 0
        let stemArea = 0
        let stemShade = 0
        for(const triangle of triangles)
        {
            const [a, b, c] = triangle.map((index) => vertices[index].position)
            const signed = ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5
            if(signed < 0) triangle.reverse()

            // A triangle with stem and blade corners is shared by both, as its color blends
            const size = Math.abs(signed) / 3
            for(const index of triangle)
            {
                const { blade, shade: brightness } = vertices[index]
                area += size * blade
                shade += size * blade * brightness
                stemArea += size * (1 - blade)
                stemShade += size * (1 - blade) * brightness
            }
        }
        const meanShade = area > 0 ? shade / area : 1

        const positions = new Float32Array(vertices.length * 3)
        const normals = new Float32Array(vertices.length * 3)
        const tones = new Float32Array(vertices.length * 2)
        vertices.forEach((vertex, i) =>
        {
            positions.set([vertex.position[0] / aspect, vertex.position[1], vertex.position[2]], i * 3)
            normals.set(vertex.normal, i * 3)
            tones.set([vertex.blade, vertex.blade > 0.5 ? vertex.shade / meanShade : vertex.shade], i * 2)
        })

        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
        geometry.setAttribute('leafTone', new THREE.BufferAttribute(tones, 2))
        geometry.setIndex(triangles.flat())

        // The texture's mean color has its stem in it, and this shape draws its own:
        // the stem's share of the area, and of the color (with its brightness),
        // so the blade's color can leave it out (see LeafRenderer)
        geometry.userData.stemShare = stemArea / (area + stemArea)
        geometry.userData.stemWeight = stemShade / (area + stemArea)

        return geometry
    }
}

const mix = (a, b, t) => a + (b - a) * t

// Pine sprig (leaf_variant_1): a thin brown stem to the tip, straight needles
// in pairs leaning towards the tip, shorter near it, and a tuft at the end
const PINE_ASPECT = 0.6
const PINE_STEM_HALF_WIDTH = [0.016, 0.008] // at the bottom and at the top
const PINE_PAIRS = 8
const PINE_FIRST_NEEDLE = 0.1 // the bare stem below it
const PINE_STEM_TOP = 0.87 // where the last needles end, and the tuft starts
const PINE_NEEDLE_LENGTH = [0.38, 0.15] // first pair, last pair
const PINE_NEEDLE_ANGLE = [42, 35] // degrees from the stem
const PINE_NEEDLE_TILT = 0.1 // the tip leaves the plane by this much of the needle's length, up and down in turns
const PINE_TUFT = [[0, 1], [0.07, 0.975]] // tips of the tuft's middle needle and of its side ones (x, y)

/**
 * A pine sprig, as a comb: on each side of the stem, the needles stand one
 * after the other, each from the base of the one below to the base of the
 * one above, so they share those vertices and a needle is only one more (its
 * tip). That also makes them wide at the base (about 0.05 of the leaf
 * across): from afar they stay closer to a pixel and flicker less. The stem's
 * top corners are the last needles' bases, and the tuft grows from them.
 *
 * Stem (2 triangles), 8 pairs of needles (16) and a tuft of 3: 21 triangles,
 * 39 vertices. Every normal is +Z, as on the plane: the tips only leave it a
 * little, up and down in turns, so a sprig seen edge-on is not a line.
 */
export function createPineGeometry()
{
    const shape = new ShapeBuilder()
    const stemHalf = (y) => mix(PINE_STEM_HALF_WIDTH[0], PINE_STEM_HALF_WIDTH[1], y / PINE_STEM_TOP)
    const tipShade = (y) => mix(0.98, 1.15, y)
    const level = (k) => mix(PINE_FIRST_NEEDLE, PINE_STEM_TOP, k / PINE_PAIRS) // base of needle k, along the stem

    // The bases, one more than the needles per side: [left, right] at each level.
    // On the stem's edge, which is straight, so the stem and needles meet without overlapping
    const bases = Array.from({ length: PINE_PAIRS + 1 }, (_, k) =>
    {
        const y = level(k)
        return [-1, 1].map((side) => shape.vertex(side * stemHalf(y), y, 0, UP, k === PINE_PAIRS ? 0 : 1, 0.85))
    })

    // Stem: from the anchor to the top bases
    const a = shape.vertex(-stemHalf(0), 0, 0, UP, 0, 0.85)
    const b = shape.vertex(stemHalf(0), 0, 0, UP, 0, 0.85)
    const [d, c] = bases[PINE_PAIRS]
    shape.triangle(a, b, c)
    shape.triangle(a, c, d)

    // Needles
    for(let k = 0; k < PINE_PAIRS; k++)
    {
        const f = k / (PINE_PAIRS - 1)
        const length = mix(PINE_NEEDLE_LENGTH[0], PINE_NEEDLE_LENGTH[1], Math.pow(f, 1.3))
        const angle = THREE.MathUtils.degToRad(mix(PINE_NEEDLE_ANGLE[0], PINE_NEEDLE_ANGLE[1], f))
        const middle = (level(k) + level(k + 1)) * 0.5
        const tilt = (k % 2 === 0 ? 1 : -1) * PINE_NEEDLE_TILT * length
        const tipY = middle + Math.cos(angle) * length

        for(const [i, side] of [-1, 1].entries())
        {
            const tip = shape.vertex(side * (stemHalf(middle) + Math.sin(angle) * length), tipY, tilt, UP, 1, tipShade(tipY))
            shape.triangle(bases[k][i], bases[k + 1][i], tip)
        }
    }

    // Tuft: a needle straight up from the stem's top, and one to each side
    // sharing its edge (beside it, not over it)
    const apex = shape.vertex(PINE_TUFT[0][0], PINE_TUFT[0][1], 0, UP, 1, tipShade(1))
    shape.triangle(d, c, apex)
    shape.triangle(d, apex, shape.vertex(-PINE_TUFT[1][0], PINE_TUFT[1][1], 0.01, UP, 1, tipShade(PINE_TUFT[1][1])))
    shape.triangle(c, shape.vertex(PINE_TUFT[1][0], PINE_TUFT[1][1], -0.01, UP, 1, tipShade(PINE_TUFT[1][1])), apex)

    return shape.build(PINE_ASPECT)
}

// Broadleaf (leaf03_variant_1): oval with an acute tip and a toothed edge,
// folded in a V along the midrib, on a short petiole
const BROADLEAF_ASPECT = 0.8
const BROADLEAF_BLADE_BASE = 0.14 // where the petiole meets the blade
const BROADLEAF_HALF_WIDTH = 0.38
const BROADLEAF_FOLD = 0.2 // the edges rise this much per unit out from the midrib (about 11 degrees)
const BROADLEAF_PETIOLE_HALF_WIDTH = 0.013
// The edge, from the base to the tip: where along the blade (0 to 1) and how
// far out, of the outline's width. A tooth is a notch and then a tip, further out
const BROADLEAF_EDGE = [
    [0.12, 1], // smooth below the first tooth
    [0.28, 1.05], [0.36, 0.9],
    [0.46, 1.05], [0.53, 0.9],
    [0.63, 1.05], [0.69, 0.9],
    [0.78, 1.06], [0.83, 0.88],
    [0.91, 1.1]
]

/**
 * The outline's half width, along the blade (0 base, 1 tip): narrow at the
 * base, widest at 0.42, pointed at the tip. As slender as the texture: about a
 * third of the leaf's box is blade (0.34 of 0.8 x 1), as in leaf03.
 */
const broadleafWidth = (s) => BROADLEAF_HALF_WIDTH * Math.pow(Math.sin(Math.PI * Math.pow(s, 0.8)), 1.9)

/**
 * An oval, toothed leaf: each half of the blade is a polygon (base, the edge
 * with its 5 teeth, tip, middle of the midrib) of 11 triangles, plus a
 * petiole of 1: 23 triangles, 29 vertices. Each half is flat and tilted up
 * from the midrib, with its own normal, so the fold shows in the shading.
 */
export function createBroadleafGeometry()
{
    const shape = new ShapeBuilder()
    const bottom = BROADLEAF_BLADE_BASE
    const along = (s) => mix(bottom, 1, s)

    for(const side of [-1, 1])
    {
        const normal = new THREE.Vector3(-side * BROADLEAF_FOLD, 0, 1).normalize().toArray()
        const point = (x, y, shade) => ({ x, y, index: shape.vertex(x, y, Math.abs(x) * BROADLEAF_FOLD, normal, 1, shade) })

        // Midrib darker, the edge lighter towards the tip
        const contour = [
            point(0, bottom, 0.8),
            ...BROADLEAF_EDGE.map(([s, out]) => point(side * broadleafWidth(s) * out, along(s), mix(0.95, 1.12, s))),
            point(0, 1, 1),
            point(0, along(0.5), 0.8)
        ]

        const triangles = THREE.ShapeUtils.triangulateShape(contour.map(({ x, y }) => new THREE.Vector2(x, y)), [])
        for(const [i, j, k] of triangles) shape.triangle(contour[i].index, contour[j].index, contour[k].index)
    }

    // Petiole: from a point at the anchor to the base of the blade, beside it
    const p = BROADLEAF_PETIOLE_HALF_WIDTH
    shape.triangle(shape.vertex(0, 0, 0, UP, 0, 0.85), shape.vertex(p, bottom, 0, UP, 0, 1), shape.vertex(-p, bottom, 0, UP, 0, 1))

    return shape.build(BROADLEAF_ASPECT)
}

/** The shapes params.lowPolyShape can name, with their width / height. */
export const LOW_POLY_SHAPES = {
    pine: { aspect: PINE_ASPECT, create: createPineGeometry },
    broadleaf: { aspect: BROADLEAF_ASPECT, create: createBroadleafGeometry }
}
