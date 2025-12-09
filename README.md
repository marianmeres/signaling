# @marianmeres/signaling

A simple WebRTC signaling server built with [Demino](https://jsr.io/@marianmeres/demino).

## What is a Signaling Server?

WebRTC enables direct peer-to-peer communication between browsers, but before two peers can
connect directly, they need a way to:

1. **Discover each other** - know who to connect to
2. **Exchange connection information** - SDP offers/answers describing media capabilities
3. **Exchange network paths** - ICE candidates describing how to reach each other

A signaling server is a **message relay** that facilitates this initial handshake. It doesn't
handle any actual media or data - just passes messages between peers until they establish
a direct connection.

```
┌─────────┐                                      ┌─────────┐
│ Peer A  │                                      │ Peer B  │
└────┬────┘                                      └────┬────┘
     │                                                │
     │  1. Connect to signaling server               │
     │────────────────┐                              │
     │                ▼                              │
     │         ┌─────────────┐                       │
     │         │  Signaling  │◄──────────────────────│ 2. Connect
     │         │   Server    │                       │
     │         └──────┬──────┘                       │
     │                │                              │
     │◄───────────────┤  3. Exchange SDP & ICE      │
     │                ├─────────────────────────────►│
     │                │                              │
     │◄───────────────┴─────────────────────────────►│
     │                                               │
     │  4. Direct P2P connection established         │
     │◄─────────────────────────────────────────────►│
     │                                               │
```

## Motivation

While developing various WebRTC clients, I found myself repeatedly prototyping one-off
signaling server implementations. This package provides a reusable, well-tested signaling
server that can be:

- Used as a **standalone server** for quick testing
- Integrated as **middleware** into existing Demino applications
- Run locally or deployed to any Deno-compatible hosting

The implementation uses **Server-Sent Events (SSE)** instead of WebSockets, which simplifies
deployment (no sticky sessions needed) while still providing real-time push capabilities.

## Installation

### From JSR (recommended)

```bash
deno add jsr:@marianmeres/signaling
```

### Direct import

```typescript
import { createSignaling } from "jsr:@marianmeres/signaling";
```

## Quick Start

### Option 1: Run as standalone server (fastest)

```bash
# Run directly from JSR
deno run --allow-net jsr:@marianmeres/signaling/server

# Or with options
deno run --allow-net jsr:@marianmeres/signaling/server --port 3000 --debug
```

### Option 2: Clone and run locally

```bash
git clone https://github.com/marianmeres/signaling.git
cd signaling
deno task server
```

### Option 3: Use as middleware in your app

```typescript
import { createSignaling } from "jsr:@marianmeres/signaling";
import { demino, deminoCompose } from "jsr:@marianmeres/demino";

const app = demino();
app.get("/", () => "My App");

const signaling = createSignaling({ mountPath: "/signal", debug: true });

Deno.serve(deminoCompose([app, signaling]));
```

## CLI Options

```
deno task server [options]

Options:
  --port, -p <number>   Port to listen on (default: 9090)
                        Auto-finds next available port if taken
  --host, -h <string>   Host to bind to (default: 0.0.0.0)
  --mount, -m <string>  Mount path for signaling routes (default: /signal)
  --debug, -d           Enable debug logging
  --help                Show help message
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/room/[roomId]/[peerId]` | Open SSE connection (join room) |
| `POST` | `/room/[roomId]/[peerId]` | Send signal to another peer |
| `GET` | `/room/[roomId]` | List peers in room |
| `GET` | `/example/*` | Static example files (if enabled) |

### SSE Events (server → client)

| Event | Description | Data |
|-------|-------------|------|
| `connected` | Connection established | `{ peerId, roomId, peers: [...] }` |
| `peer-joined` | Another peer joined | `{ peerId }` |
| `peer-left` | A peer left | `{ peerId }` |
| `signal` | Incoming signal | `{ from, type, payload }` |

### POST Body (client → server)

```json
{
  "to": "target-peer-id",
  "type": "offer" | "answer" | "candidate",
  "payload": { ... }
}
```

## Client Example (Browser)

Here's how to use the signaling server with
[@marianmeres/webrtc](https://jsr.io/@marianmeres/webrtc):

```javascript
import { WebRtcManager } from "@marianmeres/webrtc";

// Browser WebRTC factory
const webrtcFactory = {
  createPeerConnection: (config) => new RTCPeerConnection(config),
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  enumerateDevices: () => navigator.mediaDevices.enumerateDevices(),
};

class SignalingClient {
  constructor(serverUrl, roomId, peerId) {
    this.serverUrl = serverUrl;
    this.roomId = roomId;
    this.peerId = peerId;
    this.eventSource = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = `${this.serverUrl}/room/${this.roomId}/${this.peerId}`;
      this.eventSource = new EventSource(url);

      this.eventSource.addEventListener("connected", (e) => {
        const data = JSON.parse(e.data);
        resolve(data);
      });

      this.eventSource.addEventListener("peer-joined", (e) => {
        this.onPeerJoined?.(JSON.parse(e.data));
      });

      this.eventSource.addEventListener("peer-left", (e) => {
        this.onPeerLeft?.(JSON.parse(e.data));
      });

      this.eventSource.addEventListener("signal", (e) => {
        this.onSignal?.(JSON.parse(e.data));
      });

      this.eventSource.onerror = reject;
    });
  }

  async send(to, type, payload) {
    const url = `${this.serverUrl}/room/${this.roomId}/${this.peerId}`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, type, payload }),
    });
  }

  close() {
    this.eventSource?.close();
  }
}
```

## Full WebRTC Example with @marianmeres/webrtc

Here's a complete example using the `WebRtcManager` for proper state management:

```javascript
// Shared setup for both peers
function createPeer(peerId, roomId, signalingUrl) {
  const manager = new WebRtcManager(webrtcFactory, {
    peerConfig: { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] },
  });

  const signaling = new SignalingClient(signalingUrl, roomId, peerId);
  let remotePeerId = null;

  // Handle ICE candidates
  manager.on(WebRtcManager.EVENT_ICE_CANDIDATE, (candidate) => {
    if (remotePeerId && candidate) {
      signaling.send(remotePeerId, "candidate", candidate.toJSON());
    }
  });

  return { manager, signaling, getRemotePeerId: () => remotePeerId, setRemotePeerId: (id) => remotePeerId = id };
}

// OFFERER (Alice) - initiates the connection
async function startAsOfferer(peerId, roomId, signalingUrl) {
  const { manager, signaling, setRemotePeerId } = createPeer(peerId, roomId, signalingUrl);

  signaling.onPeerJoined = async ({ peerId: joinedPeerId }) => {
    // Only initiate if we have the lower ID (avoids glare)
    if (peerId < joinedPeerId) {
      setRemotePeerId(joinedPeerId);
      await manager.connect();

      // Create data channel (offerer creates it)
      manager.createDataChannel("messages");

      // Create and send offer
      const offer = await manager.createOffer();
      await manager.setLocalDescription(offer);
      await signaling.send(joinedPeerId, "offer", offer);
    }
  };

  signaling.onSignal = async ({ from, type, payload }) => {
    if (type === "answer") {
      await manager.setRemoteDescription(payload);
    } else if (type === "candidate") {
      await manager.addIceCandidate(payload);
    }
  };

  await signaling.connect();
  return { manager, signaling };
}

// ANSWERER (Bob) - responds to offers
async function startAsAnswerer(peerId, roomId, signalingUrl) {
  const { manager, signaling, setRemotePeerId } = createPeer(peerId, roomId, signalingUrl);

  signaling.onSignal = async ({ from, type, payload }) => {
    if (type === "offer") {
      setRemotePeerId(from);
      await manager.connect();

      // Set remote description FIRST
      await manager.setRemoteDescription(payload);

      // Create and send answer
      const answer = await manager.createAnswer();
      await manager.setLocalDescription(answer);
      await signaling.send(from, "answer", answer);
    } else if (type === "candidate") {
      await manager.addIceCandidate(payload);
    }
  };

  await signaling.connect();
  return { manager, signaling };
}
```

### Adding Bidirectional Audio

For audio, the **answerer** requires special handling (see Troubleshooting section below):

```javascript
// OFFERER: Simply add track before creating offer
await manager.connect();
const audioTrack = getLocalAudioTrack(); // Your audio source
manager.peerConnection.addTrack(audioTrack, audioStream);
const offer = await manager.createOffer();
// ... continue as normal

// ANSWERER: Must use replaceTrack on the existing transceiver
await manager.connect();
await manager.setRemoteDescription(offer);

// Find the transceiver from the offer (has mid !== null)
const transceivers = manager.peerConnection.getTransceivers();
const audioTransceiver = transceivers.find(
  (t) => t.mid !== null && t.receiver.track?.kind === "audio"
);

if (audioTransceiver) {
  await audioTransceiver.sender.replaceTrack(localAudioTrack);
  audioTransceiver.direction = "sendrecv";
}

const answer = await manager.createAnswer();
// ... continue as normal
```

## Configuration Options

```typescript
interface SignalingOptions {
  // Mount path for routes (default: "/signal")
  mountPath?: string;

  // Max age before room cleanup in ms (default: 5 minutes)
  maxRoomAge?: number;

  // Max age before peer cleanup in ms (default: 2 minutes)
  maxPeerAge?: number;

  // Enable CORS headers (default: true)
  cors?: boolean;

  // Enable debug logging via demino's native logger (default: false)
  debug?: boolean;
}
```

## Notes

- **Memory-only storage**: All state is kept in memory. Restarting the server clears all rooms.
- **Lazy cleanup**: Stale peers and rooms are cleaned up on the next incoming request.
- **Two peers per room**: Current implementation is optimized for 1:1 connections.
- **No authentication**: The server is fully open. Add your own auth middleware if needed.
- **CORS enabled**: Cross-origin requests are allowed by default.

## Example: Text Chat Demo

The `example/` directory contains a complete working demo of two peers exchanging text
messages over WebRTC, using this signaling server for connection establishment.

### Running the Example

1. Start the signaling server:
   ```bash
   deno task server
   ```

2. Serve the example files (in another terminal):
   ```bash
   deno run --allow-net --allow-read https://deno.land/std/http/file_server.ts example/
   ```

3. Open http://localhost:4507/ in your browser

You'll see two chat windows side by side (Alice and Bob). Once both connect to the
signaling server, they establish a direct WebRTC data channel and can exchange messages.

### Example Structure

```
example/
├── index.html     # Container with two iframes (Alice + Bob side by side)
├── peer1.html     # Alice's chat UI
├── peer2.html     # Bob's chat UI
└── peer.js        # Shared Peer class (WebRTC + signaling logic)
```

### How It Works

1. Both peers connect to the signaling server via SSE (`GET /signal/room/demo-room/[peerId]`)
2. When Alice sees Bob is already in the room (or vice versa), she initiates the WebRTC handshake
3. SDP offer/answer and ICE candidates are exchanged through the signaling server
4. Once the data channel opens, messages flow directly peer-to-peer (server not involved)

The `peer.js` file demonstrates the complete flow and can serve as a reference
implementation for your own WebRTC clients.

### Beep Audio Demo

The example also includes bidirectional WebRTC audio streaming via beep buttons. This
demonstrates real WebRTC audio track negotiation (not just data channel messaging).

## Troubleshooting: Bidirectional WebRTC Audio

When implementing bidirectional audio between peers, the **answerer** (the peer receiving
the offer) requires careful transceiver handling. Here are the key lessons learned:

### The Problem

With WebRTC, the **offerer** simply calls `addTrack()` before creating the offer. But for
the **answerer**, calling `addTrack()` before or after `setRemoteDescription()` creates a
**new transceiver** instead of reusing the one from the offer. This results in:

- Two transceivers on the answerer side
- The answerer's audio track not being included in the negotiated SDP
- One-way audio (offerer → answerer works, but not the reverse)

### The Solution

The answerer must:

1. Call `setRemoteDescription(offer)` **first** - this creates a transceiver from the offer
2. Find that specific transceiver (the one with `mid !== null`)
3. Use `replaceTrack()` to add the local audio track to its sender
4. Set `direction = "sendrecv"` to enable bidirectional audio
5. Then create the answer

```javascript
// ANSWERER: Correct approach for bidirectional audio
await peerConnection.setRemoteDescription(offer);

// Find the transceiver created from the offer (has mid assigned)
const transceivers = peerConnection.getTransceivers();
const audioTransceiver = transceivers.find(
  (t) => t.mid !== null && t.receiver.track?.kind === "audio"
);

if (audioTransceiver) {
  // Replace sender's track (don't use addTrack!)
  await audioTransceiver.sender.replaceTrack(localAudioTrack);
  // Enable bidirectional audio
  audioTransceiver.direction = "sendrecv";
}

const answer = await peerConnection.createAnswer();
await peerConnection.setLocalDescription(answer);
```

### Key Points

- **`mid !== null`**: Transceivers from the remote offer have a `mid` assigned; locally-created ones have `mid = null`
- **`replaceTrack()` vs `addTrack()`**: `replaceTrack()` reuses the existing transceiver; `addTrack()` creates a new one
- **`direction` property**: Must be set to `"sendrecv"` before `createAnswer()` for it to be reflected in the SDP
- **`currentDirection`**: Read-only property showing the actual negotiated direction (verify it's `"sendrecv"` after negotiation)

### Debugging Tips

If audio only works in one direction:

1. Log the transceivers after `setLocalDescription(answer)`:
   ```javascript
   transceivers.forEach((t, i) => {
     console.log(`Transceiver ${i}: mid=${t.mid}, direction=${t.direction},
       currentDirection=${t.currentDirection},
       sender.track=${t.sender.track?.kind},
       receiver.track=${t.receiver.track?.kind}`);
   });
   ```

2. Check for:
   - Multiple transceivers (should be one for audio)
   - `currentDirection` should be `"sendrecv"` on both peers
   - `sender.track` should be `"audio"` (not `null`)

3. On the receiving side, check if the track is `muted`:
   ```javascript
   track.onunmute = () => console.log("Track unmuted - audio should flow now");
   ```

## License

MIT
