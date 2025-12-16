/**
 * WebRTC Service for P2P Video Streaming
 * Handles peer-to-peer video connection between players
 */

import {
  doc,
  collection,
  setDoc,
  onSnapshot,
  deleteDoc,
  type Unsubscribe,
} from 'firebase/firestore'
import { getDb, isFirebaseEnabled } from '@/services/firebase'

// ICE servers for NAT traversal
// STUN: Helps discover public IP (free, sufficient for ~80% of connections)
// TURN: Relays traffic when direct connection fails (required for ~20% behind strict NAT)
const getIceServers = (): RTCConfiguration => {
  const iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ]

  // Add TURN server if configured (significantly improves connectivity)
  // Get credentials from environment variables (Twilio, Xirsys, coturn, etc.)
  const turnUrl = import.meta.env.VITE_TURN_URL
  const turnUsername = import.meta.env.VITE_TURN_USERNAME
  const turnCredential = import.meta.env.VITE_TURN_CREDENTIAL

  if (turnUrl && turnUsername && turnCredential) {
    iceServers.push({
      urls: turnUrl,
      username: turnUsername,
      credential: turnCredential,
    })
    console.log('[WebRTC] TURN server configured')
  }

  return { iceServers }
}

const ICE_SERVERS = getIceServers()

export interface WebRTCConnection {
  peerConnection: RTCPeerConnection
  localStream: MediaStream | null
  remoteStream: MediaStream | null
  dataChannel: RTCDataChannel | null
  unsubscribes: Unsubscribe[]
}

/**
 * Create a WebRTC peer connection for a room
 */
export async function createPeerConnection(
  roomId: string,
  playerId: string,
  isHost: boolean,
  localStream: MediaStream,
  onRemoteStream: (stream: MediaStream) => void,
  onDataChannel?: (channel: RTCDataChannel) => void
): Promise<WebRTCConnection | null> {
  if (!isFirebaseEnabled()) {
    console.warn('[WebRTC] Firebase not enabled')
    return null
  }

  const db = getDb()
  if (!db) {
    console.error('[WebRTC] No database instance')
    return null
  }

  const pc = new RTCPeerConnection(ICE_SERVERS)
  const unsubscribes: Unsubscribe[] = []
  let remoteStream: MediaStream | null = null
  let dataChannel: RTCDataChannel | null = null
  
  // Queue for ICE candidates that arrive before remote description is set
  const pendingIceCandidates: RTCIceCandidateInit[] = []
  let remoteDescriptionSet = false

  // Add local tracks to connection with optimized video constraints
  // The opponent view is small, so we can significantly reduce resolution/framerate
  for (const track of localStream.getTracks()) {
    if (track.kind === 'video') {
      // Clone and constrain video track for lower bandwidth
      // Original track stays high-res for hand tracking
      const clonedTrack = track.clone()
      try {
        await clonedTrack.applyConstraints({
          width: { ideal: 320 },
          height: { ideal: 240 },
          frameRate: { ideal: 15 },
        })
        console.log('[WebRTC] Video constrained to 320x240@15fps for lower bandwidth')
      } catch (e) {
        console.warn('[WebRTC] Failed to apply video constraints:', e)
      }
      pc.addTrack(clonedTrack, localStream)
    } else {
      pc.addTrack(track, localStream)
    }
  }

  // Data channel setup - host creates, guest receives
  if (isHost) {
    // Host creates the data channel
    dataChannel = pc.createDataChannel('gameState', {
      ordered: false, // Allow out-of-order for lower latency
      maxRetransmits: 0, // No retransmits for real-time data
    })
    dataChannel.onopen = () => {
      console.log('[WebRTC] Data channel opened (host)')
      onDataChannel?.(dataChannel!)
    }
  } else {
    // Guest receives the data channel
    pc.ondatachannel = (event) => {
      dataChannel = event.channel
      
      // Handle case where channel is already open
      if (dataChannel.readyState === 'open') {
        console.log('[WebRTC] Data channel already open (guest)')
        onDataChannel?.(dataChannel)
      } else {
        dataChannel.onopen = () => {
          console.log('[WebRTC] Data channel opened (guest)')
          onDataChannel?.(dataChannel!)
        }
      }
    }
  }

  // Handle incoming remote tracks
  pc.ontrack = (event) => {
    if (!remoteStream) {
      remoteStream = new MediaStream()
    }
    remoteStream.addTrack(event.track)
    onRemoteStream(remoteStream)
  }

  // Signaling paths in Firestore
  const signalingDoc = doc(db, 'rooms', roomId, 'signaling', playerId)
  const remoteSigDoc = doc(db, 'rooms', roomId, 'signaling', isHost ? 'guest' : 'host')
  const iceCandidatesCol = collection(db, 'rooms', roomId, 'signaling', playerId, 'iceCandidates')
  const remoteIceCol = collection(db, 'rooms', roomId, 'signaling', isHost ? 'guest' : 'host', 'iceCandidates')

  // Helper to add ICE candidate (queues if remote description not set)
  const addIceCandidate = async (candidateData: RTCIceCandidateInit) => {
    if (!remoteDescriptionSet) {
      pendingIceCandidates.push(candidateData)
      return
    }
    try {
      const candidate = new RTCIceCandidate(candidateData)
      await pc.addIceCandidate(candidate)
    } catch (error) {
      console.error('[WebRTC] Failed to add ICE candidate:', error)
    }
  }

  // Helper to flush queued ICE candidates after remote description is set
  const flushPendingIceCandidates = async () => {
    remoteDescriptionSet = true
    for (const candidateData of pendingIceCandidates) {
      try {
        const candidate = new RTCIceCandidate(candidateData)
        await pc.addIceCandidate(candidate)
      } catch (error) {
        console.error('[WebRTC] Failed to add queued ICE candidate:', error)
      }
    }
    pendingIceCandidates.length = 0
  }

  // Handle ICE candidates with batching to reduce Firestore writes
  // Candidates are collected and written in batches every 100ms
  const pendingOutgoingCandidates: RTCIceCandidateInit[] = []
  let batchTimeout: ReturnType<typeof setTimeout> | null = null

  const flushCandidateBatch = async () => {
    if (pendingOutgoingCandidates.length === 0) return
    
    const batch = [...pendingOutgoingCandidates]
    pendingOutgoingCandidates.length = 0
    batchTimeout = null

    try {
      // Write all candidates as a single document with array
      const batchDoc = doc(iceCandidatesCol, `batch_${Date.now()}`)
      await setDoc(batchDoc, { candidates: batch })
      console.log(`[WebRTC] Sent ${batch.length} ICE candidates in batch`)
    } catch (error) {
      console.error('[WebRTC] Failed to send ICE candidates batch:', error)
    }
  }

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      pendingOutgoingCandidates.push(event.candidate.toJSON())
      
      // Schedule batch flush if not already scheduled
      if (!batchTimeout) {
        batchTimeout = setTimeout(flushCandidateBatch, 100)
      }
    } else {
      // ICE gathering complete - flush any remaining candidates
      if (batchTimeout) {
        clearTimeout(batchTimeout)
        batchTimeout = null
      }
      flushCandidateBatch()
    }
  }

  // Listen for remote ICE candidates (supports both batched and individual formats)
  const unsubIce = onSnapshot(remoteIceCol, (snapshot) => {
    snapshot.docChanges().forEach((change) => {
      if (change.type === 'added') {
        const data = change.doc.data()
        // Check if this is a batched document (has 'candidates' array)
        if (data.candidates && Array.isArray(data.candidates)) {
          for (const candidate of data.candidates) {
            addIceCandidate(candidate as RTCIceCandidateInit)
          }
        } else {
          // Legacy individual candidate format
          addIceCandidate(data as RTCIceCandidateInit)
        }
      }
    })
  })
  unsubscribes.push(unsubIce)

  try {
    if (isHost) {
      // Host creates offer
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      
      await setDoc(signalingDoc, {
        type: 'offer',
        sdp: offer.sdp,
        timestamp: Date.now(),
      })

      // Wait for answer
      const unsubAnswer = onSnapshot(remoteSigDoc, async (snapshot) => {
        const data = snapshot.data()
        if (data?.type === 'answer' && pc.signalingState === 'have-local-offer') {
          try {
            await pc.setRemoteDescription(new RTCSessionDescription({
              type: 'answer',
              sdp: data.sdp,
            }))
            // Now flush any ICE candidates that arrived early
            await flushPendingIceCandidates()
          } catch (error) {
            console.error('[WebRTC] Failed to set remote description:', error)
          }
        }
      })
      unsubscribes.push(unsubAnswer)
    } else {
      // Guest waits for offer, then creates answer
      const unsubOffer = onSnapshot(remoteSigDoc, async (snapshot) => {
        const data = snapshot.data()
        if (data?.type === 'offer' && pc.signalingState === 'stable') {
          try {
            await pc.setRemoteDescription(new RTCSessionDescription({
              type: 'offer',
              sdp: data.sdp,
            }))
            // Now flush any ICE candidates that arrived early
            await flushPendingIceCandidates()
            
            const answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)
            
            await setDoc(signalingDoc, {
              type: 'answer',
              sdp: answer.sdp,
              timestamp: Date.now(),
            })
          } catch (error) {
            console.error('[WebRTC] Failed to process offer:', error)
          }
        }
      })
      unsubscribes.push(unsubOffer)
    }
  } catch (error) {
    console.error('[WebRTC] Signaling failed:', error)
    pc.close()
    return null
  }

  return {
    peerConnection: pc,
    localStream,
    remoteStream,
    dataChannel,
    unsubscribes,
  }
}

/**
 * Close and cleanup WebRTC connection
 */
export async function closePeerConnection(
  connection: WebRTCConnection | null,
  roomId: string,
  playerId: string
): Promise<void> {
  if (!connection) return

  // Unsubscribe from all listeners
  connection.unsubscribes.forEach((unsub) => unsub())

  // Close peer connection
  connection.peerConnection.close()

  // Cleanup signaling data
  if (isFirebaseEnabled()) {
    const db = getDb()
    if (db) {
      try {
        await deleteDoc(doc(db, 'rooms', roomId, 'signaling', playerId))
      } catch (error) {
        console.error('[WebRTC] Failed to cleanup signaling:', error)
      }
    }
  }
}

