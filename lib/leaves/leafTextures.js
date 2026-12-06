import * as THREE from 'three/webgpu'

/**
 * Leaf textures, supplied by the app like the tree's GLB: the library ships
 * none. A list of 1 to MAX_LEAF_TEXTURES entries { url | texture, weight, name }:
 *
 *   url      image to load: PNG or WebP with alpha, the stem at the bottom
 *            centre, any proportion: the leaf is as tall as params.leafSize
 *            and as wide as the image's width / height says
 *   texture  an already loaded THREE.Texture, instead of url. It is used as
 *            it is: set its colorSpace to THREE.SRGBColorSpace yourself, and
 *            its anisotropy to renderer.getMaxAnisotropy() for leaves seen
 *            edge-on. Its proportion is read from its image, so it must be
 *            loaded already
 *   weight   how often it appears, relative to the others (see textureVariants.js)
 *   name     only for messages
 *
 * No list, or an empty one, draws the leaves with the built-in leaf shape
 * instead (see LeafRenderer.js).
 */
export const MAX_LEAF_TEXTURES = 5

export function checkLeafTextures(list)
{
    if(list === undefined || list === null) return []
    if(!Array.isArray(list))
        throw new Error('textures debe ser una lista de texturas de hoja: [{ url, weight }].')
    if(list.length > MAX_LEAF_TEXTURES)
        throw new Error(`Se pasaron ${list.length} texturas de hoja; el máximo es ${MAX_LEAF_TEXTURES}.`)

    list.forEach((entry, index) =>
    {
        const item = typeof entry === 'string' ? { url: entry } : entry
        if(item === null || typeof item !== 'object' || (!item.url && !item.texture?.isTexture))
            throw new Error(`La textura de hoja ${index + 1} necesita \`url\` o \`texture\` (un THREE.Texture ya cargado).`)
    })

    return list
}

/**
 * Loads the ones given by url, once. They are shared by the single leaf material.
 * With a renderer, they get its highest anisotropic filtering: leaves seen
 * almost edge-on (on the ground, from low down) keep their detail instead of
 * fading into a blurred mipmap.
 */
export async function loadLeafTextures(list, renderer = null)
{
    const loader = new THREE.TextureLoader()

    return Promise.all(checkLeafTextures(list).map(async (entry, index) =>
    {
        const item = typeof entry === 'string' ? { url: entry } : entry
        if(item.texture) return item.texture

        try
        {
            const texture = await loader.loadAsync(item.url)
            texture.colorSpace = THREE.SRGBColorSpace
            texture.name = item.name ?? `leaf${index + 1}`
            if(renderer !== null) texture.anisotropy = renderer.getMaxAnisotropy()
            return texture
        }
        catch(error)
        {
            throw new Error(`No se ha podido cargar la textura de hoja "${item.url}".`)
        }
    }))
}

/**
 * [width, height] of a leaf texture, read from its image: an <img>, an
 * ImageBitmap, a canvas, a video, or the { width, height } of a data or
 * compressed texture.
 */
export function leafTextureSize(texture, index)
{
    const image = texture.image
    const width = image?.naturalWidth || image?.videoWidth || image?.displayWidth || image?.width || 0
    const height = image?.naturalHeight || image?.videoHeight || image?.displayHeight || image?.height || 0

    if(!(width > 0 && height > 0))
        throw new Error(`La textura de hoja ${index + 1} no tiene imagen todavía: su proporción sale de la imagen, así que tiene que estar cargada (por ejemplo con TextureLoader.loadAsync).`)

    return [width, height]
}

/** Width / height of a leaf texture. */
export function leafTextureAspect(texture, index)
{
    const [width, height] = leafTextureSize(texture, index)
    return width / height
}

/**
 * The leaf textures as the layers of one array texture, so each fragment reads
 * only its leaf's own: with separate textures every one of them is sampled and
 * the leaf's own selected, one read per texture (see LeafRenderer).
 *
 * Each texture is copied on the GPU, every mipmap level, so the array holds the
 * same texels and the leaves look the same. Null, and the textures stay
 * separate, with a single texture or when they can't share an array: not the
 * same size, or not plain 8-bit RGBA images (compressed, or data).
 */
export function createLeafTextureArray(renderer, textures)
{
    if(textures.length < 2) return null

    const first = textures[0]
    const [width, height] = leafTextureSize(first, 0)
    const shared = textures.every((texture, index) =>
    {
        if(texture.isCompressedTexture || texture.isDataTexture || texture.isDataArrayTexture) return false
        if(texture.format !== THREE.RGBAFormat || texture.type !== THREE.UnsignedByteType || texture.colorSpace !== first.colorSpace) return false
        const [w, h] = leafTextureSize(texture, index)
        return w === width && h === height
    })
    if(!shared) return null

    const array = new THREE.DataArrayTexture(new Uint8Array(width * height * 4 * textures.length), width, height, textures.length)
    array.name = 'leafTextures'
    array.colorSpace = first.colorSpace
    array.magFilter = first.magFilter
    array.minFilter = first.minFilter
    array.wrapS = first.wrapS
    array.wrapT = first.wrapT
    array.anisotropy = first.anisotropy
    // For the renderer to make every mipmap level, down to 1 x 1. It fills them
    // once, from the empty array, and the copies then replace every level
    array.generateMipmaps = true
    array.needsUpdate = true

    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1
    const region = new THREE.Box2(new THREE.Vector2(), new THREE.Vector2())
    const layer = new THREE.Vector3()
    textures.forEach((texture, index) =>
    {
        for(let level = 0; level < levels; level++)
        {
            region.max.set(Math.max(1, width >> level), Math.max(1, height >> level))
            renderer.copyTextureToTexture(texture, array, region, layer.set(0, 0, index), level, level)
        }
    })

    return array
}

// Mean color: the image is read at most this many pixels on its longest side
const MEAN_COLOR_SIZE = 256

const srgbToLinear = (value) => (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4))

/**
 * The mean color of a leaf texture's opaque pixels (alpha from 0.5, as the
 * alpha test keeps them), in linear space: how the leaf looks from afar,
 * where mipmapping averages it. For the low poly leaves, which have no
 * texture. Null if the image can't be read (a compressed texture, or one from
 * another origin without CORS).
 */
export function leafTextureColor(texture)
{
    try
    {
        const [imageWidth, imageHeight] = leafTextureSize(texture, 0)
        const scale = Math.min(1, MEAN_COLOR_SIZE / Math.max(imageWidth, imageHeight))
        const width = Math.max(1, Math.round(imageWidth * scale))
        const height = Math.max(1, Math.round(imageHeight * scale))

        const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height })
        const context = canvas.getContext('2d', { willReadFrequently: true })
        context.drawImage(texture.image, 0, 0, width, height)
        const data = context.getImageData(0, 0, width, height).data

        const sum = [0, 0, 0]
        let count = 0
        for(let i = 0; i < data.length; i += 4)
        {
            if(data[i + 3] < 128) continue
            sum[0] += srgbToLinear(data[i] / 255)
            sum[1] += srgbToLinear(data[i + 1] / 255)
            sum[2] += srgbToLinear(data[i + 2] / 255)
            count++
        }
        if(count === 0) return null

        return new THREE.Color().setRGB(sum[0] / count, sum[1] / count, sum[2] / count, THREE.LinearSRGBColorSpace)
    }
    catch(error)
    {
        console.warn(`[leaves] No se pudo leer el color de la textura "${texture.name}" para las hojas low poly: se usa params.leafColor.`, error)
        return null
    }
}
