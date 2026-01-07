/**
 * OpenAI Realtime API Integration
 * Handles WebSocket connection and audio streaming to/from OpenAI Realtime API
 */

const WebSocket = require("ws");
const EventEmitter = require("events");

class OpenAIRealtimeClient extends EventEmitter {
  constructor(apiKey, options = {}) {
    super();
    this.apiKey = apiKey;
    this.ws = null;
    this.isConnected = false;
    this.sessionId = null;
    this.audioBuffer = [];
    this.isSpeaking = false;
    this.config = {
      model: options.model || "gpt-realtime",
      voice: options.voice || "alloy",
      temperature: options.temperature || 0.8,
      max_response_output_tokens: options.max_response_output_tokens || 4096,
      instructions:
        options.instructions ||
        "You are a helpful assistant answering a phone call. Be conversational, friendly, and concise.",
      ...options,
    };
  }

  /**
   * Connect to OpenAI Realtime API
   */
  connect() {
    return new Promise((resolve, reject) => {
      const url = `wss://api.openai.com/v1/realtime?model=${this.config.model}`;

      this.ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "OpenAI-Beta": "realtime=v1",
        },
      });

      this.ws.on("open", () => {
        console.log("Connected to OpenAI Realtime API");
        this.isConnected = true;
        this.emit("connected");
        this.sendConfig();
        resolve();
      });

      this.ws.on("message", (data) => {
        try {
          const message = JSON.parse(data.toString());
          this.handleMessage(message);
        } catch (error) {
          console.error("Error parsing OpenAI message:", error);
        }
      });

      this.ws.on("error", (error) => {
        console.error("OpenAI WebSocket error:", error);
        this.emit("error", error);
        reject(error);
      });

      this.ws.on("close", () => {
        console.log("Disconnected from OpenAI Realtime API");
        this.isConnected = false;
        this.emit("disconnected");
      });
    });
  }

  /**
   * Send configuration to OpenAI Realtime API
   */
  sendConfig() {
    this.send({
      type: "session.update",
      session: {
        modalities: ["text", "audio"],
        instructions: this.config.instructions,
        voice: this.config.voice,
        temperature: this.config.temperature,
        max_response_output_tokens: this.config.max_response_output_tokens,
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        input_audio_transcription: {
          model: "whisper-1",
        },
        turn_detection: {
          type: "server_vad",
          threshold: 0.7, // Balanced: lower than 0.8 for faster detection, higher than 0.6 to reduce noise
          prefix_padding_ms: 200, // Reduced from 300ms for faster speech detection
          silence_duration_ms: 1500, // Balanced: enough for poor networks but not too long
        },
      },
    });
  }

  /**
   * Handle incoming messages from OpenAI Realtime API
   */
  handleMessage(message) {
    // Debug: Log all message types to help diagnose issues (including deltas for audio)
    if (message.type) {
      if (message.type.includes("delta") && message.type.includes("audio")) {
        console.log(
          `📨 OpenAI message: ${message.type} (${
            message.delta ? message.delta.length : 0
          } bytes)`
        );
      } else if (!message.type.includes("delta")) {
        console.log(`📨 OpenAI message: ${message.type}`);
      }
    }

    // Handle session update
    if (
      message.type === "session.created" ||
      message.type === "session.updated"
    ) {
      this.sessionId = message.session?.id;
      console.log("OpenAI session created/updated:", this.sessionId);
      this.emit("sessionReady");
    }

    // Handle audio output from OpenAI
    if (
      message.type === "response.audio.delta" ||
      message.type === "conversation.item.output_audio.delta"
    ) {
      const audioBase64 = message.delta;
      if (audioBase64) {
        try {
          const audioBuffer = Buffer.from(audioBase64, "base64");
          console.log(
            `🔊 Received audio chunk from OpenAI (${audioBuffer.length} bytes)`
          );
          this.emit("audio", audioBuffer);
        } catch (err) {
          console.error("❌ Error decoding audio delta:", err.message);
        }
      } else {
        console.warn("⚠️ Audio delta message received but delta is empty");
      }
    }

    // Handle response audio started
    if (message.type === "response.audio.started") {
      console.log("🎵 OpenAI audio output started");
    }

    // Handle response started
    if (
      message.type === "response.created" ||
      message.type === "response.audio.started"
    ) {
      console.log("✅ OpenAI response started - audio generation beginning");
      this.isSpeaking = true;
    }

    // Handle audio transcription (input from user)
    if (
      message.type === "conversation.item.input_audio_transcription.completed"
    ) {
      const transcript = message.transcript || "";
      if (transcript) {
        console.log("User transcript:", transcript);
        this.emit("userTranscript", transcript);
      }
    }

    // Handle AI response transcription
    if (message.type === "response.audio_transcript.delta") {
      const transcript = message.delta || "";
      // Don't emit delta transcripts - too noisy
      // Just accumulate for the final transcript
    }

    if (message.type === "response.audio_transcript.done") {
      const transcript = message.transcript || "";
      if (transcript) {
        console.log("AI transcript:", transcript);
        this.emit("transcript", transcript);
      }
      this.isSpeaking = false;
      this.emit("speechEnded");
    }

    // Handle speech events
    if (message.type === "input_audio_buffer.speech_started") {
      this.emit("userSpeechStarted");
    }

    if (message.type === "input_audio_buffer.speech_stopped") {
      this.emit("userSpeechStopped");
    }

    // Handle response cancellation
    if (message.type === "response.cancelled") {
      console.log("🛑 OpenAI response cancelled");
      this.isSpeaking = false;
      this.emit("responseCancelled");
    }

    if (
      message.type === "response.done" ||
      message.type === "response.audio_transcript.done"
    ) {
      console.log("✅ OpenAI response completed");
      this.emit("responseDone");
    }

    // Handle conversation item created
    if (message.type === "conversation.item.created") {
      console.log("✅ Conversation item created - ready for response");
      this.emit("conversationItemCreated");
    }

    // Handle transcription failures
    if (message.type === "conversation.item.input_audio_transcription.failed") {
      console.warn(
        "⚠️ Audio transcription failed:",
        message.error || "Unknown error"
      );
      // This is not critical - we can still continue, but log the error details
      if (message.error) {
        console.warn(
          "⚠️ Transcription error details:",
          JSON.stringify(message.error)
        );
      }
    }

    // Handle transcription completed
    if (
      message.type === "conversation.item.input_audio_transcription.completed"
    ) {
      console.log("✅ Audio transcription completed");
    }

    // Handle errors
    if (message.type === "error") {
      // Ignore "response_cancel_not_active" errors - these are benign
      if (
        message.error &&
        message.error.code !== "response_cancel_not_active"
      ) {
        console.error("❌ OpenAI API error:", message.error);
        this.emit("error", message.error);
      }
    }
  }

  /**
   * Send audio data to OpenAI (PCM16 format)
   * @param {Buffer} audioBuffer - PCM16 audio buffer
   */
  sendAudio(audioBuffer) {
    if (!this.isConnected || !this.ws) {
      console.warn("Cannot send audio: not connected to OpenAI");
      return;
    }

    // Convert audio buffer to base64
    const audioBase64 = audioBuffer.toString("base64");

    this.send({
      type: "input_audio_buffer.append",
      audio: audioBase64,
    });
  }

  /**
   * Send text message to OpenAI (alternative to audio)
   */
  sendText(text) {
    if (!this.isConnected || !this.ws) {
      console.warn("Cannot send text: not connected to OpenAI");
      return;
    }

    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: text,
          },
        ],
      },
    });
  }

  /**
   * Start response generation
   */
  startResponse() {
    if (!this.isConnected || !this.ws) {
      console.warn("⚠️ Cannot start response: not connected to OpenAI");
      return;
    }

    if (this.ws.readyState !== WebSocket.OPEN) {
      console.warn("⚠️ Cannot start response: WebSocket not open");
      return;
    }

    console.log("📤 Sending response.create to OpenAI...");
    const responseMessage = {
      type: "response.create",
      response: {
        modalities: ["text", "audio"],
      },
    };

    console.log("📤 Response message:", JSON.stringify(responseMessage));
    this.send(responseMessage);
  }

  /**
   * Send a message over WebSocket
   */
  send(data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    } else {
      console.warn("Cannot send message: WebSocket not open");
    }
  }

  /**
   * Close the connection
   */
  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isConnected = false;
  }
}

module.exports = OpenAIRealtimeClient;
