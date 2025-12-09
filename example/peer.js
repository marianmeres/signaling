/**
 * Simple WebRTC Peer using the signaling server and @marianmeres/webrtc
 */
import { WebRtcManager } from "https://esm.sh/@marianmeres/webrtc";
import { createClog } from "https://esm.sh/@marianmeres/clog";
import { SignalingClient } from "./signaling.js";
import { COLORS } from "./config.js";
import { BeepAudio } from "./beep.js";

// Browser WebRTC factory
const webrtcFactory = {
	createPeerConnection: (config) => new RTCPeerConnection(config),
	getUserMedia: (constraints) =>
		navigator.mediaDevices.getUserMedia(constraints),
	enumerateDevices: () => navigator.mediaDevices.enumerateDevices(),
};

const DATA_CHANNEL_LABEL = "messages";

export class Peer {
	constructor(config) {
		this.peerId = config.peerId;
		this.roomId = config.roomId;
		this.signalingUrl = config.signalingUrl;
		this.logger =
			config.logger ||
			createClog(`peer:${config.peerId}`, {
				color: COLORS[config.peerId],
			});
		this.onMessage = config.onMessage || (() => {});
		this.onStateChange = config.onStateChange || (() => {});
		this.onRemoteStream = config.onRemoteStream || (() => {});
		this.onBeep = config.onBeep || (() => {});

		// Audio for beep tones (WebRTC audio track)
		this.beepAudio = new BeepAudio();

		/** @type {SignalingClient|null} */
		this.signaling = null;

		/** @type {WebRtcManager|null} */
		this.manager = null;

		/** @type {string|null} */
		this.remotePeerId = null;

		this.connected = false;
		this.pendingCandidates = [];
		this.remoteDescriptionSet = false;
	}

	createManager() {
		this.manager = new WebRtcManager(webrtcFactory, {
			peerConfig: {
				iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
			},
			autoReconnect: false,
			debug: false,
		});

		// Handle ICE candidates - send to remote peer via signaling
		this.manager.on(WebRtcManager.EVENT_ICE_CANDIDATE, (candidate) => {
			if (this.remotePeerId && candidate && this.signaling) {
				this.signaling.sendSignal(
					this.remotePeerId,
					"candidate",
					candidate.toJSON()
				);
			}
		});

		// Handle state changes
		this.manager.on(WebRtcManager.EVENT_STATE_CHANGE, (state) => {
			this.logger.debug(`Manager state: ${state}`);
			if (state === "CONNECTED") {
				this.connected = true;
				this.onStateChange("connected");
			} else if (state === "DISCONNECTED") {
				// Manager already disconnected - just clean up our state (don't call manager.disconnect again)
				this.cleanupState();
				this.onStateChange("disconnected");
			} else if (state === "ERROR") {
				this.handleError();
			}
		});

		// Handle data channel open
		this.manager.on(WebRtcManager.EVENT_DATA_CHANNEL_OPEN, ({ label }) => {
			this.logger.log(`Data channel "${label}" open`);
			this.onStateChange("channel-open");

			// Close signaling connection - no longer needed once WebRTC is established
			if (this.signaling) {
				this.signaling.close();
			}
		});

		// Handle data channel close
		this.manager.on(WebRtcManager.EVENT_DATA_CHANNEL_CLOSE, ({ label }) => {
			this.logger.debug(`Data channel "${label}" closed`);
		});

		// Handle incoming messages
		this.manager.on(
			WebRtcManager.EVENT_DATA_CHANNEL_MESSAGE,
			({ data }) => {
				// Check if it's a beep notification
				try {
					const parsed = JSON.parse(data);
					if (parsed.type === "beep") {
						this.onBeep(parsed.frequency);
						return;
					}
				} catch {
					// Not JSON, treat as regular message
				}
				this.onMessage(data);
			}
		);
	}

	// Setup ontrack handler - must be called after manager.connect()
	setupTrackHandler() {
		this.manager.peerConnection.ontrack = (event) => {
			this.logger.log(`Received remote audio track`);
			if (event.streams && event.streams[0]) {
				this.onRemoteStream(event.streams[0]);
			}
		};
	}

	/**
	 * Connect to signaling server and start WebRTC negotiation when appropriate.
	 */
	connect() {
		// Create signaling client with event handlers
		this.signaling = new SignalingClient(
			{
				signalingUrl: this.signalingUrl,
				roomId: this.roomId,
				peerId: this.peerId,
				logger: this.logger,
			},
			{
				onPeerLeft: ({ peerId }) => {
					if (peerId === this.remotePeerId) {
						this.handleDisconnect();
					}
				},
				onSignal: (signal) => this.handleSignal(signal),
				onShouldInitiate: (remotePeerId) => {
					this.remotePeerId = remotePeerId;
					this.initiateConnection();
				},
			}
		);

		return this.signaling.connect();
	}

	async initiateConnection() {
		this.logger.log(`Initiating connection to ${this.remotePeerId}...`);
		this.remoteDescriptionSet = false;
		this.pendingCandidates = [];

		// Create fresh manager
		this.createManager();

		// Start connection (this also initializes internally)
		await this.manager.connect();

		// Setup track handler (must be after connect when peerConnection exists)
		this.setupTrackHandler();

		// Ensure AudioContext is ready before adding track (needs user gesture)
		await this.beepAudio.ensureReady();

		// Add audio track for beep tones (must be added before creating offer)
		const audioTrack = this.beepAudio.getTrack();
		this.manager.peerConnection.addTrack(audioTrack, this.beepAudio.stream);

		// Create data channel for offerer (answerer receives it via ondatachannel)
		this.manager.createDataChannel(DATA_CHANNEL_LABEL);

		// Create and send offer
		const offer = await this.manager.createOffer();
		if (!offer) {
			this.logger.error(`Failed to create offer`);
			return;
		}
		const localSet = await this.manager.setLocalDescription(offer);
		if (!localSet) {
			this.logger.error(`Failed to set local description`);
			return;
		}
		this.logger.debug(
			`Local description set, signaling state: ${this.manager.peerConnection?.signalingState}`
		);
		await this.signaling.sendSignal(this.remotePeerId, "offer", offer);
		this.logger.log(`Sent offer to ${this.remotePeerId}`);
	}

	async handleSignal({ from, type, payload }) {
		if (type === "offer") {
			// Skip if we already have an active connection
			if (this.connected) {
				this.logger.debug(`Already connected, ignoring offer`);
				return;
			}

			this.remotePeerId = from;
			this.remoteDescriptionSet = false;
			this.pendingCandidates = [];

			// Clean up existing manager if any
			if (this.manager) {
				this.manager.reset();
				this.manager = null;
			}

			// Create fresh manager
			this.createManager();

			// Start connection
			await this.manager.connect();

			// Setup track handler (must be after connect when peerConnection exists)
			this.setupTrackHandler();

			// Set remote description FIRST - this creates the transceiver from the offer
			await this.manager.setRemoteDescription(payload);
			this.remoteDescriptionSet = true;

			// Flush any buffered candidates
			await this.flushPendingCandidates();

			// Ensure AudioContext is ready before adding track (needs user gesture)
			await this.beepAudio.ensureReady();

			// Find the transceiver created from the offer (has mid assigned) and add our track to it
			const audioTrack = this.beepAudio.getTrack();
			const transceivers = this.manager.peerConnection.getTransceivers();

			// Find the transceiver with mid !== null (the one from the offer)
			const audioTransceiver = transceivers.find(
				(t) => t.mid !== null && t.receiver.track?.kind === "audio"
			);

			if (audioTransceiver) {
				// Replace the sender's track with our audio track
				await audioTransceiver.sender.replaceTrack(audioTrack);
				// Set direction to sendrecv so we both send and receive
				audioTransceiver.direction = "sendrecv";
			} else {
				this.logger.error(`No audio transceiver found from offer`);
			}

			const answer = await this.manager.createAnswer();
			await this.manager.setLocalDescription(answer);
			await this.signaling.sendSignal(from, "answer", answer);
			this.logger.log(`Sent answer to ${from}`);
		} else if (type === "answer") {
			const remoteSet = await this.manager.setRemoteDescription(payload);
			if (!remoteSet) {
				this.logger.error(`Failed to set remote description (answer)`);
				return;
			}
			this.remoteDescriptionSet = true;

			// Flush any buffered candidates
			await this.flushPendingCandidates();

			// For offerer: manually get remote audio stream from transceiver
			// (ontrack might not fire since transceiver was created with the offer)
			const transceivers = this.manager.peerConnection.getTransceivers();
			const audioTransceiver = transceivers.find(
				(t) => t.receiver.track?.kind === "audio"
			);
			if (audioTransceiver && audioTransceiver.receiver.track) {
				const remoteStream = new MediaStream([
					audioTransceiver.receiver.track,
				]);
				this.onRemoteStream(remoteStream);
			}
		} else if (type === "candidate") {
			// Buffer candidates if remote description not yet set
			if (!this.remoteDescriptionSet || !this.manager) {
				this.pendingCandidates.push(payload);
				this.logger.debug(
					`Buffered ICE candidate (remote description not ready)`
				);
			} else {
				await this.manager.addIceCandidate(payload);
			}
		}
	}

	async flushPendingCandidates() {
		if (this.pendingCandidates.length > 0) {
			this.logger.debug(
				`Flushing ${this.pendingCandidates.length} buffered ICE candidates`
			);
			for (const candidate of this.pendingCandidates) {
				await this.manager.addIceCandidate(candidate);
			}
			this.pendingCandidates = [];
		}
	}

	sendMessage(message) {
		if (this.manager && this.connected) {
			return this.manager.sendData(DATA_CHANNEL_LABEL, message);
		}
		return false;
	}

	async sendBeep(frequency, duration = 300) {
		if (this.connected) {
			// Ensure AudioContext is ready (user interaction context)
			await this.beepAudio.ensureReady();
			// Send notification via data channel so receiver can log it
			this.manager.sendData(
				DATA_CHANNEL_LABEL,
				JSON.stringify({ type: "beep", frequency })
			);
			// Play the tone (streams via WebRTC audio track)
			await this.beepAudio.playTone(frequency, duration);
			return true;
		}
		return false;
	}

	/**
	 * Clean up local state without calling manager methods.
	 * Used when manager is already disconnected/reset.
	 */
	cleanupState() {
		this.connected = false;
		this.remotePeerId = null;
		this.remoteDescriptionSet = false;
		this.pendingCandidates = [];
		this.manager = null;
	}

	handleDisconnect() {
		if (this.manager) {
			this.manager.disconnect();
		}
		this.cleanupState();
		this.onStateChange("disconnected");
	}

	handleError() {
		this.logger.error(`WebRTC error occurred`);
		if (this.manager) {
			// From ERROR state, only reset() is valid (not disconnect)
			this.manager.reset();
		}
		this.cleanupState();
		this.onStateChange("disconnected");
	}

	disconnect() {
		this.handleDisconnect();
		if (this.signaling) {
			this.signaling.reset();
			this.signaling = null;
		}
		this.logger.log(`Disconnected`);
	}
}
