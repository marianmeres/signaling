/**
 * Manages WebRTC audio for beep tones.
 * Creates an audio track that can be added to RTCPeerConnection,
 * and provides methods to play tones through it.
 */
export class BeepAudio {
	constructor() {
		// Lazy initialization - created on first use after user interaction
		this.audioContext = null;
		this.destination = null;
		this.stream = null;
	}

	// Initialize AudioContext (call after user interaction)
	init() {
		if (!this.audioContext) {
			this.audioContext = new AudioContext();
			this.destination = this.audioContext.createMediaStreamDestination();
			this.stream = this.destination.stream;
		}
	}

	// Get the audio track to add to RTCPeerConnection
	getTrack() {
		this.init();
		return this.stream.getAudioTracks()[0];
	}

	// Ensure AudioContext is running (call after user interaction)
	async ensureReady() {
		this.init();
		if (this.audioContext.state === "suspended") {
			await this.audioContext.resume();
		}
	}

	// Play a beep tone (streams to remote peer via WebRTC audio track)
	async playTone(frequency, duration = 300) {
		this.init();
		// Resume context if suspended (browser autoplay policy)
		if (this.audioContext.state === "suspended") {
			await this.audioContext.resume();
		}

		const oscillator = this.audioContext.createOscillator();
		const gainNode = this.audioContext.createGain();

		oscillator.connect(gainNode);
		gainNode.connect(this.destination);

		oscillator.frequency.value = frequency;
		oscillator.type = "sine";

		const now = this.audioContext.currentTime;
		gainNode.gain.setValueAtTime(0.5, now);
		gainNode.gain.exponentialRampToValueAtTime(0.01, now + duration / 1000);

		oscillator.start(now);
		oscillator.stop(now + duration / 1000);
	}
}
