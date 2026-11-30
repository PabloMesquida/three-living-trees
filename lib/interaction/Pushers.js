import * as THREE from 'three/webgpu'
import { ROLE_BRANCH } from '../tree/TreeAsset.js'

/**
 * Objects that push a tree as they move through it: a character walking
 * under the branches, a ball, a car. Each one is a vertical capsule from the
 * object's position (its feet) up to `height`, `radius` wide.
 *
 * Every frame each object's velocity is taken from how far it moved, and:
 *
 *   - in a tree with bones, every branch bone whose span the capsule touches
 *     gets a push with that velocity, the same spring the pointer drives
 *     (BranchRig.applyPush), and like the pointer a kick when it starts
 *     touching it, so even a slow walk makes it react. Leaves let go by the
 *     usual rule.
 *   - in a tree without bones (and each tree of a forest), a capsule inside the
 *     crown pushes the whole crown, as the pointer does.
 *
 * An object standing still pushes nothing. It all runs on the CPU, a few
 * segment tests per branch bone and object.
 */

const MIN_SPEED = 0.05 // m/s: slower than this counts as standing still
const MAX_SPEED = 20 // m/s: faster than this is a jump of the object, not a hit, and pushes nothing
const PUSH_SPEED = 6 // m/s, like the pointer: the most a push counts
const ENTER_SPEED = 1.6 // like the pointer: touching a branch always gets a reaction, even at a crawl
const ENTER_DURATION = 1 / 30
const DEFAULT_RADIUS = 0.3
const DEFAULT_HEIGHT = 1.7
const DEFAULT_STRENGTH = 1

const _position = new THREE.Vector3()
const _velocity = new THREE.Vector3()
const _top = new THREE.Vector3()
const _head = new THREE.Vector3()
const _tail = new THREE.Vector3()
const _onCapsule = new THREE.Vector3()
const _onBone = new THREE.Vector3()
const _base = new THREE.Vector3()
const _point = new THREE.Vector3()
const _vertex = new THREE.Vector3()
const _kick = new THREE.Vector3()
const _inverse = new THREE.Matrix4()
const _d1 = new THREE.Vector3()
const _d2 = new THREE.Vector3()
const _r = new THREE.Vector3()

/**
 * Closest points between segments p1-q1 and p2-q2 (Ericson, Real-Time
 * Collision Detection 5.1.9), written to c1 and c2. Returns the squared distance.
 */
function closestPoints(p1, q1, p2, q2, c1, c2)
{
    _d1.subVectors(q1, p1)
    _d2.subVectors(q2, p2)
    _r.subVectors(p1, p2)
    const a = _d1.dot(_d1)
    const e = _d2.dot(_d2)
    const f = _d2.dot(_r)
    let s = 0
    let t = 0

    if(a <= 1e-12 && e <= 1e-12) { /* both points */ }
    else if(a <= 1e-12) t = THREE.MathUtils.clamp(f / e, 0, 1)
    else
    {
        const c = _d1.dot(_r)
        if(e <= 1e-12) s = THREE.MathUtils.clamp(-c / a, 0, 1)
        else
        {
            const b = _d1.dot(_d2)
            const denominator = a * e - b * b
            s = denominator > 1e-12 ? THREE.MathUtils.clamp((b * f - c * e) / denominator, 0, 1) : 0
            t = (b * s + f) / e
            if(t < 0) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1) }
            else if(t > 1) { t = 1; s = THREE.MathUtils.clamp((b - c) / a, 0, 1) }
        }
    }

    c1.copy(p1).addScaledVector(_d1, s)
    c2.copy(p2).addScaledVector(_d2, t)
    return c1.distanceToSquared(c2)
}

export class Pushers
{
    /** `tree`: the LeafTree (or LeafForest) these objects push. */
    constructor(tree)
    {
        this.tree = tree
        this.list = new Map() // object -> { radius, height, previous, moved }
        this.branches = null // rigged trees: [{ bone, index, tail (bone space) }], built on first use
    }

    get size()
    {
        return this.list.size
    }

    add(object, { radius = DEFAULT_RADIUS, height = DEFAULT_HEIGHT, strength = DEFAULT_STRENGTH } = {})
    {
        if(object?.isObject3D !== true)
            throw new Error('addPusher necesita un Object3D (por ejemplo, el personaje).')

        const previous = this.list.get(object)
        this.list.set(object, { radius, height, strength, previous: previous?.previous ?? null, touching: previous?.touching ?? new Set() })
    }

    remove(object)
    {
        this.list.delete(object)
    }

    /**
     * Each branch bone's span, base to tip: from its head to the farthest
     * vertex it owns, in the bone's own space so it follows the bone. A
     * Sapling branch with one bone runs from the trunk to the branch's tip.
     */
    measureBranches()
    {
        const { asset } = this.tree
        const tails = new Map()

        asset.root.updateMatrixWorld(true)

        for(const mesh of asset.meshes)
        {
            if(mesh.isSkinnedMesh !== true) continue

            const { skinIndex, skinWeight, position } = mesh.geometry.attributes
            const joints = mesh.skeleton.bones.map((bone) => asset.boneIndex.get(bone))

            for(let v = 0; v < position.count; v++)
            {
                let best = 0
                for(let k = 1; k < 4; k++)
                    if(skinWeight.getComponent(v, k) > skinWeight.getComponent(v, best)) best = k

                const index = joints[skinIndex.getComponent(v, best)]
                if(asset.roles[index] !== ROLE_BRANCH) continue

                const bone = asset.bones[index]
                mesh.getVertexPosition(v, _vertex).applyMatrix4(mesh.matrixWorld)
                const distance = _vertex.distanceToSquared(_head.setFromMatrixPosition(bone.matrixWorld))
                const tail = tails.get(index)
                if(tail === undefined || distance > tail.distance)
                    tails.set(index, { distance, point: _vertex.clone() })
            }
        }

        this.branches = [...tails].map(([index, { point }]) =>
        {
            const bone = asset.bones[index]
            return { bone, index, tail: point.applyMatrix4(_inverse.copy(bone.matrixWorld).invert()) }
        })
    }

    /** After the pointer, before the rig steps: the pushes last one frame, like the pointer's. */
    update(deltaTime)
    {
        if(this.list.size === 0 || deltaTime <= 0) return

        const { asset } = this.tree

        for(const [object, pusher] of this.list)
        {
            object.updateWorldMatrix(true, false)
            _position.setFromMatrixPosition(object.matrixWorld)

            const previous = pusher.previous
            pusher.previous = _position.clone()
            if(previous === null) continue

            _velocity.subVectors(_position, previous).divideScalar(deltaTime)
            const speed = _velocity.length()
            if(speed < MIN_SPEED || speed > MAX_SPEED)
            {
                pusher.touching.clear()
                continue
            }
            _velocity.multiplyScalar(Math.min(speed, PUSH_SPEED) / speed * pusher.strength)

            _top.copy(_position).y += pusher.height

            if(asset.rigged) this.pushBranches(pusher)
            else this.pushCrowns(pusher)
        }
    }

    pushBranches(pusher)
    {
        if(this.branches === null) this.measureBranches()

        const { rig } = this.tree
        const reach = pusher.radius * pusher.radius
        const { touching } = pusher

        for(const { bone, index, tail } of this.branches)
        {
            _head.setFromMatrixPosition(bone.matrixWorld)
            _tail.copy(tail).applyMatrix4(bone.matrixWorld)

            if(closestPoints(_position, _top, _head, _tail, _onCapsule, _onBone) > reach)
            {
                touching.delete(index)
                continue
            }

            rig.applyPush(index, _onBone, _velocity)

            if(!touching.has(index))
            {
                touching.add(index)
                _kick.copy(_velocity).setLength(Math.max(_velocity.length(), ENTER_SPEED * pusher.strength))
                rig.applyPush(index, _onBone, _kick, ENTER_DURATION)
            }
        }
    }

    /** Trees without bones: a capsule within a crown (a cylinder around the trunk) pushes it. */
    pushCrowns(pusher)
    {
        const { tree } = this
        const { sway, asset } = tree
        const crown = asset.crownRadius / asset.height // crown radius per metre of tree height

        for(let index = 0; index < tree.treeCount; index++)
        {
            const height = sway.treeBase(index, _base)
            const reach = crown * height + pusher.radius
            const dx = _position.x - _base.x
            const dz = _position.z - _base.z
            if(dx * dx + dz * dz > reach * reach) continue
            if(_top.y < _base.y || _position.y > _base.y + height) continue

            // At the capsule's top, or the crown's, whichever is lower: the lever the push gets
            _point.set(_position.x, Math.min(_top.y, _base.y + height), _position.z)
            sway.applyPush(index, _point, _velocity)
        }
    }
}
