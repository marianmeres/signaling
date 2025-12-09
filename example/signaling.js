/**
 * Signaling client for WebRTC negotiation via SSE and HTTP POST.
 * This module handles all signaling server communication.
 */
import { createClog } from "https://esm.sh/@marianmeres/clog";
import { COLORS } from "./config.js";

/**
 * @typedef {Object} SignalingConfig
 * @property {string} signalingUrl - Base URL of the signaling server
 * @property {string} roomId - Room identifier
 * @property {string} peerId - This peer's identifier
 * @property {ReturnType<typeof createClog>} [logger] - Optional clog logger instance
 */

/**
 * @typedef {Object} SignalingEvents
 * @property {function({roomId: string, peers: string[]}): void} [onConnected] - Called when connected to room
 * @property {function({peerId: string}): void} [onPeerJoined] - Called when a peer joins
 * @property {function({peerId: string}): void} [onPeerLeft] - Called when a peer leaves
 * @property {function({from: string, type: string, payload: any}): void} [onSignal] - Called when signal received
 * @property {function(Event): void} [onError] - Called on connection error
 * @property {function(string): void} [onShouldInitiate] - Called when this peer should initiate (with remote peer ID)
 */

export class SignalingClient {
	/**
	 * @param {SignalingConfig} config
	 * @param {SignalingEvents} [events]
	 */
	constructor(config, events = {}) {
		this.signalingUrl = config.signalingUrl;
		this.roomId = config.roomId;
		this.peerId = config.peerId;
		this.logger =
			config.logger ||
			createClog(`signaling:${config.peerId}`, {
				color: COLORS[config.peerId],
			});

		this.onConnected = events.onConnected || (() => {});
		this.onPeerJoined = events.onPeerJoined || (() => {});
		this.onPeerLeft = events.onPeerLeft || (() => {});
		this.onSignal = events.onSignal || (() => {});
		this.onError = events.onError || (() => {});
		this.onShouldInitiate = events.onShouldInitiate || (() => {});

		/** @type {EventSource|null} */
		this.eventSource = null;

		/** @type {string|null} */
		this.remotePeerId = null;

		/** @type {boolean} */
		this.negotiationStarted = false;
	}

	/**
	 * Determines if this peer should be the initiator (offerer) based on peer ID comparison.
	 * The peer with the alphabetically lower ID initiates to avoid glare.
	 * @param {string} otherPeerId
	 * @returns {boolean}
	 */
	shouldInitiate(otherPeerId) {
		return this.peerId < otherPeerId;
	}

	/**
	 * Connect to the signaling server via SSE.
	 * @returns {Promise<{roomId: string, peers: string[]}>}
	 */
	connect() {
		const url = `${this.signalingUrl}/room/${this.roomId}/${this.peerId}`;
		this.logger.log(`Connecting to signaling server...`);

		return new Promise((resolve, reject) => {
			this.eventSource = new EventSource(url);

			this.eventSource.addEventListener("connected", (e) => {
				const data = JSON.parse(e.data);
				this.logger.log(`Connected to room "${data.roomId}"`);
				this.logger.debug(
					`Existing peers: ${
						data.peers.length ? data.peers.join(", ") : "none"
					}`
				);

				// Skip if negotiation already started
				if (this.negotiationStarted) {
					this.logger.debug(`Negotiation already started, skipping`);
					resolve(data);
					return;
				}

				this.onConnected(data);

				// If there are existing peers, determine who initiates
				if (data.peers.length > 0) {
					this.remotePeerId = data.peers[0];
					if (this.shouldInitiate(this.remotePeerId)) {
						this.logger.log(`We have lower ID, should initiate`);
						this.negotiationStarted = true;
						this.onShouldInitiate(this.remotePeerId);
					} else {
						this.logger.debug(
							`We have higher ID, waiting for offer from ${this.remotePeerId}`
						);
					}
				}

				resolve(data);
			});

			this.eventSource.addEventListener("peer-joined", (e) => {
				const data = JSON.parse(e.data);
				this.logger.log(`Peer joined: ${data.peerId}`);

				// Skip if negotiation already started
				if (this.negotiationStarted) {
					this.logger.debug(
						`Negotiation already started, ignoring peer-joined`
					);
					return;
				}

				this.onPeerJoined(data);

				// Determine who initiates
				if (!this.remotePeerId) {
					this.remotePeerId = data.peerId;
					if (this.shouldInitiate(this.remotePeerId)) {
						this.logger.log(`We have lower ID, should initiate`);
						this.negotiationStarted = true;
						this.onShouldInitiate(this.remotePeerId);
					} else {
						this.logger.debug(
							`We have higher ID, waiting for offer from ${data.peerId}`
						);
					}
				}
			});

			this.eventSource.addEventListener("peer-left", (e) => {
				const data = JSON.parse(e.data);
				this.logger.log(`Peer left: ${data.peerId}`);
				this.onPeerLeft(data);
			});

			this.eventSource.addEventListener("signal", (e) => {
				const data = JSON.parse(e.data);
				this.logger.debug(`Received ${data.type} from ${data.from}`);
				this.negotiationStarted = true;
				this.onSignal(data);
			});

			this.eventSource.onerror = (e) => {
				this.logger.warn(`Signaling connection error`);
				this.onError(e);
				// Only reject if we haven't connected yet
				if (!this.negotiationStarted) {
					reject(e);
				}
			};
		});
	}

	/**
	 * Send a signal to another peer.
	 * @param {string} to - Target peer ID
	 * @param {"offer"|"answer"|"candidate"} type - Signal type
	 * @param {any} payload - Signal payload (SDP or ICE candidate)
	 * @returns {Promise<{ok: boolean}>}
	 */
	async sendSignal(to, type, payload) {
		const url = `${this.signalingUrl}/room/${this.roomId}/${this.peerId}`;
		this.logger.debug(`Sending ${type} to ${to}`);
		const response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ to, type, payload }),
		});
		return response.json();
	}

	/**
	 * Close the signaling connection.
	 */
	close() {
		if (this.eventSource) {
			this.eventSource.close();
			this.eventSource = null;
			this.logger.log(`Signaling connection closed`);
		}
	}

	/**
	 * Reset state for reconnection.
	 */
	reset() {
		this.close();
		this.remotePeerId = null;
		this.negotiationStarted = false;
	}
}
