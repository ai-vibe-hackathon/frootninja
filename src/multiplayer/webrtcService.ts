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

  // Add local tracks to connection
  localStream.getTracks().forEach((track) => {
    pc.addTrack(track, localStream)
  })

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

  // Clean up any stale signaling data from previous sessions
  try {
    await deleteDoc(signalingDoc)
    console.log('[WebRTC] Cleaned up old signaling data')
  } catch {
    // Ignore errors - doc might not exist
  }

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

  // Handle ICE candidates - send each one individually
  pc.onicecandidate = async (event) => {
    if (event.candidate) {
      try {
        const candidateDoc = doc(iceCandidatesCol, `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
        await setDoc(candidateDoc, event.candidate.toJSON())
      } catch (error) {
        console.error('[WebRTC] Failed to send ICE candidate:', error)
      }
    } else {
      console.log('[WebRTC] ICE gathering complete')
    }
  }

  // Log connection state changes for debugging
  pc.onconnectionstatechange = () => {
    console.log('[WebRTC] Connection state:', pc.connectionState)
  }
  
  pc.oniceconnectionstatechange = () => {
    console.log('[WebRTC] ICE connection state:', pc.iceConnectionState)
  }

  // Listen for remote ICE candidates
  const unsubIce = onSnapshot(remoteIceCol, (snapshot) => {
    snapshot.docChanges().forEach((change) => {
      if (change.type === 'added') {
        const data = change.doc.data()
        // Support both batched (legacy) and individual formats
        if (data.candidates && Array.isArray(data.candidates)) {
          for (const candidate of data.candidates) {
            addIceCandidate(candidate as RTCIceCandidateInit)
          }
        } else {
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

