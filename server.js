require("dotenv").config();
const express = require("express");
const axios = require("axios");
const path = require("path");
const http = require("http");
const socketIO = require("socket.io");
const {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  MediaStream,
  nonstandard,
} = require("wrtc");
const OpenAIRealtimeClient = require("./openai-realtime");
const { AudioFrameProcessor } = require("./audio-processor");
const OpenAI = require("openai");

// STUN server allows each peer to discover its public IP for NAT traversal
const ICE_SERVERS = [{ urls: "stun:stun.relay.metered.ca:80" }];

const WHATSAPP_API_URL = `https://graph.facebook.com/v18.0/${process.env.PHONE_NUMBER_ID}/calls`;
const ACCESS_TOKEN = `Bearer ${process.env.ACCESS_TOKEN}`;

const app = express();
const server = http.createServer(app);

// Configure Socket.IO for nginx reverse proxy
const io = socketIO(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
  transports: ["websocket", "polling"],
  allowEIO3: true,
});

// Trust proxy - important for nginx reverse proxy
app.set("trust proxy", true);

// Increase body size limit for file uploads (prescriptions, images, PDFs)
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true, limit: "20mb" }));
app.use(express.static(path.join(__dirname, "public")));

/**
 * Unified webhook verification endpoint (GET request from Meta/WhatsApp)
 * Required for initial webhook setup
 * This single endpoint handles verification for both calls and messages
 */
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  // Use ACCESS_TOKEN as verify_token for simplicity
  // You can change this by adding VERIFY_TOKEN to .env
  const verifyToken = process.env.VERIFY_TOKEN || process.env.ACCESS_TOKEN;

  if (mode === "subscribe" && token === verifyToken) {
    console.log("✅ Webhook verified successfully! (Calls + Messages)");
    res.status(200).send(challenge);
  } else {
    console.warn("❌ Webhook verification failed. Invalid token or mode.");
    res.sendStatus(403);
  }
});

// Legacy endpoints for backward compatibility (redirect to unified webhook)
app.get("/call-events", (req, res) => {
  // Redirect to unified webhook
  req.url = "/webhook";
  app._router.handle(req, res);
});

app.post("/call-events", (req, res) => {
  // Redirect to unified webhook
  req.url = "/webhook";
  app._router.handle(req, res);
});

app.get("/message-events", (req, res) => {
  // Redirect to unified webhook
  req.url = "/webhook";
  app._router.handle(req, res);
});

app.post("/message-events", (req, res) => {
  // Redirect to unified webhook
  req.url = "/webhook";
  app._router.handle(req, res);
});

// State variables per call session
let whatsappPc = null;
let whatsappStream = null;
let whatsappOfferSdp = null;
let currentCallId = null;
let openaiClient = null;
let aiAudioSource = null;
let aiAudioSink = null;
let callActive = false;
let isAIResponding = false;
let outboundCallPc = null; // Store peer connection for outbound calls
let pendingOutboundCalls = new Map(); // Track outbound calls waiting for answer

// Interruption state
let userSpeechStartTime = null;
let interruptionDebounceTimer = null;
let ignoreIncomingAudio = false; // Flag to ignore audio chunks during interruption

// Browser-related state variables
let browserPc = null;
let browserSocket = null;
let browserStream = null;
let browserOfferSdp = null;

// Conversation history per user (for maintaining context)
const conversationHistory = new Map(); // Map<phoneNumber, messages[]>

// Call logs storage: Map<callId, {callId, callerName, callerNumber, startTime, endTime, duration, transcripts: []}>
const callLogs = new Map();

// Contacts storage: Map<phoneNumber, {name, phoneNumber, lastMessageTime, lastCallTime, unreadCount}>
const contacts = new Map();

// Check if AI auto-answer is enabled
const AI_AUTO_ANSWER_DEFAULT = process.env.AI_AUTO_ANSWER !== "false"; // Default: true
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// Dynamic AI state - can be changed by frontend
// Defaults to environment variable setting, but can be overridden by frontend
let aiEnabledState = AI_AUTO_ANSWER_DEFAULT;

/**
 * Get current AI enabled state
 * @returns {boolean} True if AI is enabled, false otherwise
 */
function isAIEnabled() {
  return aiEnabledState && !!OPENAI_API_KEY;
}

// Initialize OpenAI client for chat (text messages)
const openaiChat = OPENAI_API_KEY
  ? new OpenAI({ apiKey: OPENAI_API_KEY })
  : null;

// Pharmaceutical industry system prompt
const PHARMACEUTICAL_SYSTEM_PROMPT = process.env.PHARMACEUTICAL_SYSTEM_PROMPT;
/**
 * Socket.IO connection from browser client.
 */
io.on("connection", (socket) => {
  console.log(`Socket.IO connection established with browser: ${socket.id}`);

  // SDP offer from browser
  socket.on("browser-offer", async (sdp) => {
    console.log("Received SDP offer from browser.");
    browserOfferSdp = sdp;
    browserSocket = socket;
    await initiateWebRTCBridge();
  });

  // ICE candidate from browser
  socket.on("browser-candidate", async (candidate) => {
    if (!browserPc) {
      console.warn(
        "Cannot add ICE candidate: browser peer connection not initialized."
      );
      return;
    }

    try {
      await browserPc.addIceCandidate(new RTCIceCandidate(candidate));
      console.log("✅ Added ICE candidate from browser");
    } catch (err) {
      console.error("❌ Failed to add ICE candidate from browser:", err);
    }
  });

  // Reject call from browser
  socket.on("reject-call", async (callId) => {
    const result = await rejectCall(callId);
    console.log("Reject call response:", result);
  });

  // Terminate call from browser
  socket.on("terminate-call", async (callId) => {
    const result = await terminateCall(callId);
    console.log("Terminate call response:", result);
  });

  // Set AI enabled state from frontend
  socket.on("set-ai-enabled", (enabled) => {
    aiEnabledState = enabled;
    console.log(
      `🤖 AI state updated by frontend: ${enabled ? "Enabled" : "Disabled"}`
    );

    // Send confirmation back to frontend
    socket.emit("ai-state-updated", enabled);
  });

  // Send current AI state to new connections
  socket.emit("ai-state-updated", aiEnabledState);
});

/**
 * Unified webhook handler for both calls and messages
 * WhatsApp sends all events to a single webhook URL
 */
app.post("/webhook", async (req, res) => {
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    // Check if this is a call event
    if (value?.calls) {
      await handleCallEvent(value, change);
    }
    // Check if this is a message event
    else if (value?.messages) {
      await handleMessageEvent(value);
    }
    // Other events (statuses, etc.) - just acknowledge
    else {
      // This is normal - WhatsApp sends other webhook types
      // Silently acknowledge
    }

    res.sendStatus(200);
  } catch (err) {
    console.error("Error processing webhook:", err);
    res.sendStatus(500);
  }
});

/**
 * Handle call events
 */
async function handleCallEvent(value, change) {
  const call = value.calls?.[0];
  const contact = value.contacts?.[0];

  if (!call || !call.id || !call.event) {
    return;
  }

  const callId = call.id;
  currentCallId = callId;

  if (call.event === "connect") {
    const callerName = contact?.profile?.name || "Unknown";

    // For outbound calls, get phone number from stored data first
    let callerNumber = null;
    const isOutboundCall =
      call.direction === "outbound" || pendingOutboundCalls.has(callId);

    if (isOutboundCall && pendingOutboundCalls.has(callId)) {
      const outboundData = pendingOutboundCalls.get(callId);
      callerNumber = outboundData?.to || null;
      console.log(
        `📞 Using stored phone number from outbound call: ${callerNumber}`
      );
    }

    // If not found, try multiple sources
    if (!callerNumber || callerNumber === "Unknown") {
      callerNumber =
        contact?.wa_id ||
        call.from ||
        call.to ||
        value.from ||
        value.to ||
        change?.value?.from ||
        change?.value?.to;
    }

    // If still no number, try to extract from call metadata
    if (!callerNumber || callerNumber === "Unknown") {
      // For outbound calls, 'to' field contains the number
      // For inbound calls, 'from' field contains the number
      callerNumber = isOutboundCall
        ? call.to || value.to
        : call.from || value.from;
    }

    // Final fallback - use a placeholder but log warning
    if (!callerNumber || callerNumber === "Unknown") {
      console.warn(
        "⚠️ Could not determine caller number from call event. Call data:",
        JSON.stringify(call, null, 2)
      );
      console.warn("⚠️ Value data:", JSON.stringify(value, null, 2));
      callerNumber = "Unknown";
    } else {
      console.log(
        `✅ Extracted caller number: ${callerNumber} from ${
          call.direction || "inbound"
        } call`
      );
    }

    // Store call log
    const callStartTime = new Date().toISOString();
    callLogs.set(callId, {
      callId,
      callerName,
      callerNumber,
      startTime: callStartTime,
      endTime: null,
      duration: null,
      direction: call.direction || "inbound",
      transcripts: [],
    });

    // Save call to chat history
    if (!conversationHistory.has(callerNumber)) {
      conversationHistory.set(callerNumber, []);
    }
    const history = conversationHistory.get(callerNumber);
    const callStartEntry = {
      role: "system",
      content: `📞 ${
        call.direction === "outbound" ? "Outgoing" : "Incoming"
      } call started`,
      timestamp: callStartTime,
      type: "call_start",
      callId: callId,
      direction: call.direction || "inbound",
    };
    history.push(callStartEntry);

    // Keep only last 20 messages to avoid token limit
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }
    conversationHistory.set(callerNumber, history);

    // Notify frontend of new call
    io.emit("new-message", {
      phoneNumber: callerNumber,
      message: callStartEntry,
    });

    // Update or create contact
    if (!contacts.has(callerNumber)) {
      contacts.set(callerNumber, {
        name: callerName,
        phoneNumber: callerNumber,
        lastMessageTime: null,
        lastCallTime: callStartTime,
        unreadCount: 0,
      });
    } else {
      const contactData = contacts.get(callerNumber);
      contactData.name = callerName; // Update name if changed
      contactData.lastCallTime = callStartTime;
      contacts.set(callerNumber, contactData);
    }

    // Check if this is an outbound call (we initiated it) or incoming
    const isOutbound =
      call.direction === "outbound" || pendingOutboundCalls.has(callId);

    if (isOutbound) {
      console.log(
        `📞 Outbound call connected to ${callerName} (${callerNumber})`
      );
      io.emit("outbound-call-connected", { callId, callerName, callerNumber });

      // For outbound calls, we receive the answer SDP
      const answerSdp = call?.session?.sdp;

      if (isAIEnabled()) {
        // AI will handle - use stored peer connection
        const outboundCallData = pendingOutboundCalls.get(callId);
        if (outboundCallData) {
          whatsappPc = outboundCallData.pc;
          whatsappOfferSdp = answerSdp; // This is actually the answer, not offer
          // Set the global aiAudioSource from stored data
          aiAudioSource = outboundCallData.audioSource;
          pendingOutboundCalls.delete(callId);
          await initiateAIAnswer(callerName, callerNumber, true);
        } else {
          // Create new connection if not stored
          whatsappOfferSdp = answerSdp;
          await initiateAIAnswer(callerName, callerNumber, true);
        }
      } else {
        // Human will handle - set up WhatsApp peer connection with answer SDP
        console.log(
          "⚠️ AI Auto-Answer disabled - Human will handle outbound call via browser..."
        );

        // Get the stored peer connection from when we initiated the call
        const outboundCallData = pendingOutboundCalls.get(callId);
        if (outboundCallData && answerSdp) {
          // Use the stored peer connection and set the answer SDP
          whatsappPc = outboundCallData.pc;
          await whatsappPc.setRemoteDescription(
            new RTCSessionDescription({
              type: "answer",
              sdp: answerSdp,
            })
          );
          console.log(
            "WhatsApp answer SDP set for outbound call (browser mode)."
          );

          // Set up whatsapp stream handler
          whatsappStream = new MediaStream();
          whatsappPc.ontrack = (event) => {
            console.log("Audio track received from WhatsApp (outbound call).");
            event.streams[0]
              .getTracks()
              .forEach((track) => whatsappStream.addTrack(track));
          };

          // Store for bridge (browser will send offer)
          whatsappOfferSdp = answerSdp; // This is the answer, but we'll use it for reference
          // Keep outboundCallData in pendingOutboundCalls for bridge function to use
          // It will be deleted after bridge is complete

          // Emit event for browser to know call is connected
          io.emit("outbound-call-for-human", {
            callId,
            callerName,
            callerNumber,
            answerSdp,
          });
        } else {
          console.error(
            "Missing outbound call data or answer SDP for browser mode"
          );
          io.emit("outbound-call-for-human", {
            callId,
            callerName,
            callerNumber,
            answerSdp,
          });
        }
      }
    } else {
      // Incoming call
      console.log(
        `Incoming WhatsApp call from ${callerName} (${callerNumber})`
      );
      io.emit("call-is-coming", { callId, callerName, callerNumber });

      // For incoming calls, we receive the offer SDP
      whatsappOfferSdp = call?.session?.sdp;

      // Auto-answer with AI if enabled and OpenAI API key is set
      if (isAIEnabled()) {
        console.log(
          "🤖 AI Auto-Answer enabled - Answering incoming call with AI..."
        );
        await initiateAIAnswer(callerName, callerNumber, false);
      } else {
        // Fallback to browser-based bridge (original behavior)
        console.log(
          "⚠️ AI Auto-Answer disabled - Waiting for human to answer via browser..."
        );
      }
    }
  } else if (call.event === "terminate") {
    console.log(`WhatsApp call terminated. Call ID: ${callId}`);
    io.emit("call-ended");

    // Update call log with end time and duration
    if (callLogs.has(callId)) {
      const callLog = callLogs.get(callId);
      const callEndTime = new Date().toISOString();
      callLog.endTime = callEndTime;
      callLog.duration = call.duration || null;
      callLogs.set(callId, callLog);

      // Save call end to chat history
      const callerNumber = callLog.callerNumber;
      if (conversationHistory.has(callerNumber)) {
        const history = conversationHistory.get(callerNumber);
        const durationText = call.duration
          ? `${Math.floor(call.duration / 60)}:${(call.duration % 60)
              .toString()
              .padStart(2, "0")}`
          : "Unknown";
        const callEndEntry = {
          role: "system",
          content: `📞 Call ended (Duration: ${durationText})`,
          timestamp: callEndTime,
          type: "call_end",
          callId: callId,
          duration: call.duration,
        };
        history.push(callEndEntry);

        // Keep only last 20 messages
        if (history.length > 20) {
          history.splice(0, history.length - 20);
        }
        conversationHistory.set(callerNumber, history);

        // Notify frontend of call end
        io.emit("new-message", {
          phoneNumber: callerNumber,
          message: callEndEntry,
        });
      }
    }

    if (call.duration && call.status) {
      console.log(`Call duration: ${call.duration}s | Status: ${call.status}`);
    }

    // Cleanup AI client and connections
    cleanupAICall();
  } else {
    console.log(`Unhandled WhatsApp call event: ${call.event}`);
  }
}

/**
 * Handle message events
 */
async function handleMessageEvent(value) {
  const message = value.messages?.[0];
  const contact = value.contacts?.[0];
  const messageId = message?.id;
  const from = message?.from;
  const senderName = contact?.profile?.name || from;

  if (!message || !messageId || !from) {
    return;
  }

  // Process text messages
  if (message.type === "text") {
    const messageText = message.text.body;

    console.log(
      `📨 Incoming text message from ${senderName} (${from}): ${messageText}`
    );

    // Process message with AI
    await handleIncomingMessage(from, messageText, messageId, senderName);
  }
  // Process audio/voice messages
  else if (message.type === "audio" || message.type === "voice") {
    const audioId = message.audio?.id || message.voice?.id;
    const mimeType =
      message.audio?.mime_type || message.voice?.mime_type || "audio/ogg";

    console.log(
      `🎤 Incoming voice message from ${senderName} (${from}), media ID: ${audioId}`
    );

    // Process voice message with AI
    await handleIncomingVoiceMessage(
      from,
      audioId,
      messageId,
      senderName,
      mimeType
    );
  }
  // Process image messages (prescription photos)
  else if (message.type === "image") {
    const imageId = message.image?.id;
    const mimeType = message.image?.mime_type || "image/jpeg";

    console.log(
      `📷 Incoming image from ${senderName} (${from}), media ID: ${imageId}`
    );

    // Process prescription image with OCR
    await handleIncomingPrescriptionImage(
      from,
      imageId,
      messageId,
      senderName,
      mimeType
    );
  }
  // Process document messages (prescription PDFs)
  else if (message.type === "document") {
    const documentId = message.document?.id;
    const fileName = message.document?.filename || "prescription.pdf";
    const mimeType = message.document?.mime_type || "application/pdf";

    console.log(
      `📄 Incoming document from ${senderName} (${from}), media ID: ${documentId}, filename: ${fileName}`
    );

    // Only process PDF files
    if (
      mimeType === "application/pdf" ||
      fileName.toLowerCase().endsWith(".pdf")
    ) {
      // Process prescription PDF
      await handleIncomingPrescriptionPDF(
        from,
        documentId,
        messageId,
        senderName,
        fileName
      );
    } else {
      await sendWhatsAppMessage(
        from,
        "I can only process PDF prescription files. Please send your prescription as a PDF document."
      );
    }
  }
}

/**
 * Handle incoming WhatsApp voice message - download, transcribe, and respond
 */
async function handleIncomingVoiceMessage(
  from,
  audioId,
  messageId,
  senderName,
  mimeType
) {
  // Check if AI is enabled before processing voice messages
  if (!isAIEnabled()) {
    console.log("⚠️ AI is disabled - not processing voice message");
    return;
  }

  if (!openaiChat || !OPENAI_API_KEY) {
    console.warn(
      "⚠️ OpenAI API key not configured - cannot process voice messages"
    );
    return;
  }

  try {
    // Download audio file from WhatsApp
    console.log(`⬇️ Downloading audio file (ID: ${audioId})...`);
    const audioBuffer = await downloadWhatsAppMedia(audioId);

    if (!audioBuffer) {
      console.error("❌ Failed to download audio file");
      await sendWhatsAppMessage(
        from,
        "I couldn't download your voice message. Please try sending it again or send a text message instead."
      );
      return;
    }

    console.log(`✅ Audio file downloaded (${audioBuffer.length} bytes)`);

    // Transcribe audio using OpenAI Whisper API
    console.log(`🔄 Transcribing voice message...`);
    const transcription = await transcribeAudio(audioBuffer, mimeType);

    if (!transcription || !transcription.trim()) {
      console.warn("⚠️ Empty transcription received");
      await sendWhatsAppMessage(
        from,
        "I couldn't understand your voice message. Could you please send it again or type your message?"
      );
      return;
    }

    console.log(`📝 Transcribed text: "${transcription}"`);

    // Save voice message to chat history
    if (!conversationHistory.has(from)) {
      conversationHistory.set(from, []);
    }
    const history = conversationHistory.get(from);
    const voiceMessageTimestamp = new Date().toISOString();
    history.push({
      role: "user",
      content: transcription,
      timestamp: voiceMessageTimestamp,
      type: "voice", // Mark as voice message
      messageId: messageId,
    });

    // Keep only last 20 messages to avoid token limit
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }
    conversationHistory.set(from, history);

    // Update contact
    if (!contacts.has(from)) {
      contacts.set(from, {
        name: senderName,
        phoneNumber: from,
        lastMessageTime: voiceMessageTimestamp,
        lastCallTime: null,
        unreadCount: 1, // New voice message = unread
      });
    } else {
      const contactData = contacts.get(from);
      contactData.name = senderName;
      contactData.lastMessageTime = voiceMessageTimestamp;
      // Increment unread count for new voice messages
      contactData.unreadCount = (contactData.unreadCount || 0) + 1;
      contacts.set(from, contactData);
    }

    // Notify frontend of new voice message
    io.emit("new-message", {
      phoneNumber: from,
      message: {
        role: "user",
        content: transcription,
        timestamp: voiceMessageTimestamp,
        type: "voice",
      },
    });

    // Process transcribed text as a regular message
    await handleIncomingMessage(from, transcription, messageId, senderName);
  } catch (error) {
    console.error("❌ Error processing voice message:", error.message);

    // Send error message to user
    await sendWhatsAppMessage(
      from,
      "I apologize, but I'm having trouble processing your voice message. Please try sending a text message instead."
    );
  }
}

/**
 * Download media file from WhatsApp Media API
 */
async function downloadWhatsAppMedia(mediaId) {
  try {
    // Get media URL
    const mediaUrl = `https://graph.facebook.com/v18.0/${mediaId}`;
    const response = await axios.get(mediaUrl, {
      headers: {
        Authorization: ACCESS_TOKEN,
      },
    });

    const mediaUrl2 = response.data?.url;
    if (!mediaUrl2) {
      console.error("❌ No media URL in response:", response.data);
      return null;
    }

    // Download the actual media file
    const mediaResponse = await axios.get(mediaUrl2, {
      headers: {
        Authorization: ACCESS_TOKEN,
      },
      responseType: "arraybuffer",
    });

    return Buffer.from(mediaResponse.data);
  } catch (error) {
    console.error("❌ Error downloading media:", error.message);
    if (error.response) {
      console.error("Response data:", error.response.data);
    }
    return null;
  }
}

/**
 * Transcribe audio using OpenAI Whisper API
 */
async function transcribeAudio(audioBuffer, mimeType) {
  const fs = require("fs");
  const path = require("path");
  const os = require("os");

  // Create a temporary file for the audio
  const tempDir = os.tmpdir();
  const fileExt = mimeType.includes("ogg")
    ? "ogg"
    : mimeType.split("/")[1] || "ogg";
  const fileName = `voice_message_${Date.now()}.${fileExt}`;
  const tempFilePath = path.join(tempDir, fileName);

  try {
    // Write buffer to temp file
    fs.writeFileSync(tempFilePath, audioBuffer);

    // Create File object for OpenAI SDK (Node.js 20.5.0+ has File API)
    // OpenAI SDK accepts File objects created from Buffer
    let File;
    try {
      File = require("node:buffer").File;
    } catch (e) {
      // Fallback: use global File if available (some polyfills)
      File = global.File;
    }

    if (!File) {
      // If File API is not available, use fs.createReadStream
      const fileStream = fs.createReadStream(tempFilePath);

      // OpenAI SDK should accept a readable stream
      const transcription = await openaiChat.audio.transcriptions.create({
        file: fileStream,
        model: "whisper-1",
        language: "en",
      });

      // Clean up
      fs.unlinkSync(tempFilePath);
      return transcription.text;
    }

    // Create File object from buffer
    const file = new File([audioBuffer], fileName, { type: mimeType });

    // Use OpenAI Whisper API
    const transcription = await openaiChat.audio.transcriptions.create({
      file: file,
      model: "whisper-1",
      language: "en", // You can detect this dynamically if needed
    });

    // Clean up temp file
    fs.unlinkSync(tempFilePath);

    return transcription.text;
  } catch (error) {
    // Clean up temp file on error
    try {
      if (fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    } catch (cleanupError) {
      // Ignore cleanup errors
    }

    console.error("❌ Error transcribing audio:", error.message);
    throw error;
  }
}

/**
 * Handle incoming prescription image - extract text using OCR and find medicines
 */
async function handleIncomingPrescriptionImage(
  from,
  imageId,
  messageId,
  senderName,
  mimeType
) {
  // Check if AI is enabled
  if (!isAIEnabled()) {
    console.log("⚠️ AI is disabled - not processing prescription image");
    return;
  }

  if (!openaiChat || !OPENAI_API_KEY) {
    console.warn(
      "⚠️ OpenAI API key not configured - cannot process prescription images"
    );
    return;
  }

  try {
    // Download image file from WhatsApp
    console.log(`⬇️ Downloading prescription image (ID: ${imageId})...`);
    const imageBuffer = await downloadWhatsAppMedia(imageId);

    if (!imageBuffer) {
      console.error("❌ Failed to download image file");
      await sendWhatsAppMessage(
        from,
        "I couldn't download your prescription image. Please try sending it again."
      );
      return;
    }

    console.log(`✅ Image file downloaded (${imageBuffer.length} bytes)`);

    // Extract text from image using OCR
    console.log(`🔄 Extracting text from prescription image using OCR...`);
    const extractedText = await extractTextFromImage(imageBuffer);

    if (!extractedText || !extractedText.trim()) {
      console.warn("⚠️ No text extracted from image");
      await sendWhatsAppMessage(
        from,
        "I couldn't read any text from the prescription image. Please make sure the image is clear and try again."
      );
      return;
    }

    console.log(`📝 Extracted text: "${extractedText.substring(0, 200)}..."`);

    // Extract medicines from the prescription text
    const medicines = await extractMedicinesFromText(extractedText);

    if (!medicines || medicines.length === 0) {
      await sendWhatsAppMessage(
        from,
        "I couldn't find any medicines in your prescription. Please make sure the prescription is clear and contains medicine names."
      );
      return;
    }

    // Ask user which medicine they want
    await askUserWhichMedicine(from, medicines, senderName, messageId);
  } catch (error) {
    console.error("❌ Error processing prescription image:", error.message);
    await sendWhatsAppMessage(
      from,
      "I apologize, but I'm having trouble processing your prescription image. Please try sending it again or contact our support team."
    );
  }
}

/**
 * Handle incoming prescription PDF - extract text and find medicines
 */
async function handleIncomingPrescriptionPDF(
  from,
  documentId,
  messageId,
  senderName,
  fileName
) {
  // Check if AI is enabled
  if (!isAIEnabled()) {
    console.log("⚠️ AI is disabled - not processing prescription PDF");
    return;
  }

  if (!openaiChat || !OPENAI_API_KEY) {
    console.warn(
      "⚠️ OpenAI API key not configured - cannot process prescription PDFs"
    );
    return;
  }

  try {
    // Download PDF file from WhatsApp
    console.log(`⬇️ Downloading prescription PDF (ID: ${documentId})...`);
    const pdfBuffer = await downloadWhatsAppMedia(documentId);

    if (!pdfBuffer) {
      console.error("❌ Failed to download PDF file");
      await sendWhatsAppMessage(
        from,
        "I couldn't download your prescription PDF. Please try sending it again."
      );
      return;
    }

    console.log(`✅ PDF file downloaded (${pdfBuffer.length} bytes)`);

    // Validate PDF buffer
    if (!pdfBuffer || pdfBuffer.length === 0) {
      console.error("❌ PDF buffer is empty");
      await sendWhatsAppMessage(
        from,
        "The PDF file appears to be empty. Please try sending it again."
      );
      return;
    }

    // Check if buffer starts with PDF header
    const pdfHeader = pdfBuffer.slice(0, 4).toString();
    if (pdfHeader !== "%PDF") {
      console.warn(`⚠️ PDF header check failed. Header: ${pdfHeader}`);
      // Still try to process it, might be valid
    } else {
      console.log("✅ PDF header validated");
    }

    // Extract text from PDF (automatically detects if scanned or text-based)
    // Add retry logic for first attempt failures
    console.log(`🔄 Extracting text from prescription PDF...`);
    let extractedText;
    let retryCount = 0;
    const maxRetries = 2;

    while (retryCount <= maxRetries) {
      try {
        extractedText = await extractTextFromPDF(pdfBuffer);
        break; // Success, exit retry loop
      } catch (error) {
        retryCount++;
        if (retryCount > maxRetries) {
          // Final attempt failed, throw error
          throw error;
        }
        console.warn(
          `⚠️ PDF extraction attempt ${retryCount} failed, retrying... (${error.message})`
        );
        // Wait a bit before retry (exponential backoff)
        await new Promise((resolve) => setTimeout(resolve, 1000 * retryCount));
      }
    }

    if (!extractedText || !extractedText.trim()) {
      console.warn("⚠️ No text extracted from PDF");
      await sendWhatsAppMessage(
        from,
        "I couldn't read any text from the prescription PDF. Please make sure the PDF is clear and try again, or send a clear image of the prescription instead."
      );
      return;
    }

    console.log(`📝 Extracted text: "${extractedText.substring(0, 200)}..."`);

    // Extract medicines from the prescription text
    const medicines = await extractMedicinesFromText(extractedText);

    if (!medicines || medicines.length === 0) {
      await sendWhatsAppMessage(
        from,
        "I couldn't find any medicines in your prescription. Please make sure the prescription contains medicine names."
      );
      return;
    }

    // Ask user which medicine they want
    await askUserWhichMedicine(from, medicines, senderName, messageId);
  } catch (error) {
    console.error("❌ Error processing prescription PDF:", error.message);

    // Provide specific error message if it's a scanned PDF
    let errorMessage =
      "I apologize, but I'm having trouble processing your prescription PDF. ";
    if (error.message && error.message.includes("scanned")) {
      errorMessage = error.message;
    } else if (error.message && error.message.includes("XRef")) {
      errorMessage =
        "This PDF appears to be a scanned image that I cannot read directly. Please send a clear photo of your prescription instead, and I'll use OCR to read it.";
    } else {
      errorMessage +=
        "Please try sending a clear image of the prescription instead, or contact our support team.";
    }

    await sendWhatsAppMessage(from, errorMessage);
  }
}

/**
 * Extract text from image using Tesseract OCR
 */
async function extractTextFromImage(imageBuffer) {
  const { createWorker } = require("tesseract.js");
  let worker;

  try {
    console.log("🔄 Initializing Tesseract OCR worker...");
    worker = await createWorker("eng");
    console.log("✅ Tesseract worker initialized successfully");

    console.log("🔄 Processing image with OCR (this may take a moment)...");
    const {
      data: { text },
    } = await worker.recognize(imageBuffer);

    console.log(
      `✅ OCR completed. Extracted ${text ? text.length : 0} characters`
    );

    await worker.terminate();
    return text;
  } catch (error) {
    console.error("❌ Error in OCR:", error.message);
    console.error("❌ Error stack:", error.stack);

    // Try to terminate worker even on error
    if (worker) {
      try {
        await worker.terminate();
      } catch (terminateError) {
        console.error("❌ Error terminating worker:", terminateError.message);
      }
    }

    // Provide more helpful error message
    if (error.message && error.message.includes("language")) {
      throw new Error(
        "OCR language data not found. Please ensure Tesseract language data is installed."
      );
    }

    throw error;
  }
}

/**
 * Extract text from PDF using OCR (converts PDF pages to images first)
 * Used for scanned/image-based PDFs
 */
async function extractTextFromPDFUsingOCR(pdfBuffer) {
  let pdfPoppler;
  try {
    pdfPoppler = require("pdf-poppler");
    console.log("✅ pdf-poppler module loaded");
  } catch (e) {
    console.error("❌ pdf-poppler module not found:", e.message);
    throw new Error(
      "pdf-poppler module not found. Please install it using: npm install pdf-poppler. Note: This also requires poppler binaries to be installed on your system."
    );
  }

  const fs = require("fs");
  const path = require("path");
  const os = require("os");

  let pdfFilePath, outputDir;

  try {
    // Create temporary files
    const tempDir = os.tmpdir();
    console.log(`📁 Using temp directory: ${tempDir}`);

    // Check if temp directory is writable
    try {
      fs.accessSync(tempDir, fs.constants.W_OK);
      console.log("✅ Temp directory is writable");
    } catch (accessError) {
      console.error("❌ Temp directory is not writable:", tempDir);
      throw new Error(
        `Temp directory is not writable: ${tempDir}. Please check file permissions.`
      );
    }

    const pdfFileName = `prescription_${Date.now()}.pdf`;
    pdfFilePath = path.join(tempDir, pdfFileName);
    outputDir = path.join(tempDir, `pdf_images_${Date.now()}`);

    console.log(`📄 PDF file path: ${pdfFilePath}`);
    console.log(`📁 Output directory: ${outputDir}`);

    // Create output directory
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
      console.log("✅ Output directory created");
    }

    // Write PDF buffer to temporary file
    console.log(`💾 Writing PDF buffer to file (${pdfBuffer.length} bytes)...`);
    fs.writeFileSync(pdfFilePath, pdfBuffer);
    console.log("✅ PDF file written successfully");

    console.log(`📄 Converting PDF pages to images for OCR...`);

    // Convert PDF pages to images
    const options = {
      format: "png",
      out_dir: outputDir,
      out_prefix: "page",
      page: null, // Convert all pages
      scale: 2.0, // Higher scale for better OCR quality
    };

    console.log("🔄 Calling pdf-poppler convert...");
    await pdfPoppler.convert(pdfFilePath, options);
    console.log("✅ PDF conversion completed");

    // Read all generated image files
    console.log(`📂 Reading generated image files from: ${outputDir}`);
    const files = fs
      .readdirSync(outputDir)
      .filter((file) => file.endsWith(".png"))
      .sort();
    console.log(`✅ Found ${files.length} image file(s)`);

    const maxPages = Math.min(files.length, 5); // Limit to first 5 pages

    if (files.length === 0) {
      console.error("❌ No images were generated from PDF");
      throw new Error(
        "No images were generated from PDF. The PDF might be corrupted or poppler binaries are not properly installed. Please check if poppler-utils is installed on your system."
      );
    }

    let allText = "";
    for (let i = 0; i < maxPages; i++) {
      const imagePath = path.join(outputDir, files[i]);
      console.log(`📖 Reading image: ${files[i]} (${i + 1}/${maxPages})`);

      let imageBuffer;
      try {
        imageBuffer = fs.readFileSync(imagePath);
        console.log(`✅ Image loaded (${imageBuffer.length} bytes)`);
      } catch (readError) {
        console.error(`❌ Error reading image ${files[i]}:`, readError.message);
        continue; // Skip this image and continue with next
      }

      try {
        console.log(`🔄 Processing page ${i + 1}/${maxPages} with OCR...`);
        const pageText = await extractTextFromImage(imageBuffer);

        if (pageText && pageText.trim()) {
          console.log(
            `✅ Page ${i + 1} OCR completed: ${
              pageText.trim().length
            } characters extracted`
          );
          allText += pageText + "\n\n";
        } else {
          console.warn(`⚠️ Page ${i + 1} OCR returned empty text`);
        }
      } catch (ocrError) {
        console.error(`❌ OCR error on page ${i + 1}:`, ocrError.message);
        // Continue with next page instead of failing completely
        continue;
      }

      // Clean up image file
      try {
        fs.unlinkSync(imagePath);
      } catch (cleanupError) {
        console.warn(
          `⚠️ Could not delete image file ${files[i]}:`,
          cleanupError.message
        );
      }
    }

    // Clean up
    try {
      if (fs.existsSync(pdfFilePath)) {
        fs.unlinkSync(pdfFilePath);
      }
      if (fs.existsSync(outputDir)) {
        fs.rmdirSync(outputDir);
      }
    } catch (cleanupError) {
      // Ignore cleanup errors
    }

    if (files.length > maxPages) {
      console.log(
        `⚠️ Processed first ${maxPages} pages only (out of ${files.length} total)`
      );
    }

    return allText.trim();
  } catch (error) {
    // Clean up on error
    try {
      if (pdfFilePath && fs.existsSync(pdfFilePath)) {
        fs.unlinkSync(pdfFilePath);
      }
      if (outputDir && fs.existsSync(outputDir)) {
        const files = fs.readdirSync(outputDir);
        files.forEach((file) => {
          try {
            fs.unlinkSync(path.join(outputDir, file));
          } catch (e) {}
        });
        fs.rmdirSync(outputDir);
      }
    } catch (cleanupError) {
      // Ignore cleanup errors
    }

    console.error(
      "❌ Error extracting text from PDF using OCR:",
      error.message
    );
    console.error("❌ Error stack:", error.stack);

    // Provide helpful error message
    if (
      error.message &&
      (error.message.includes("poppler") ||
        error.message.includes("command") ||
        error.message.includes("ENOENT"))
    ) {
      throw new Error(
        "PDF to image conversion failed. This usually means poppler binaries are not installed on the server. Please install poppler-utils (Linux) or poppler (Windows/Mac). For scanned PDFs, you can also send a clear image of the prescription instead, and I'll use OCR to read it."
      );
    }

    if (error.message && error.message.includes("permission")) {
      throw new Error(
        "File permission error. Please check that the application has write permissions to the temp directory."
      );
    }

    throw error;
  }
}

/**
 * Extract text from PDF
 * Opens PDF, checks if it contains images (scanned) or text, then uses appropriate extraction method
 */
async function extractTextFromPDF(pdfBuffer) {
  // Validate PDF buffer first
  if (!pdfBuffer || !Buffer.isBuffer(pdfBuffer)) {
    throw new Error("Invalid PDF buffer provided");
  }

  if (pdfBuffer.length < 100) {
    throw new Error("PDF buffer is too small, file may be corrupted");
  }

  let pdfParse;
  try {
    pdfParse = require("pdf-parse");
  } catch (requireError) {
    console.error(
      "❌ pdf-parse module not found. Please run: npm install pdf-parse"
    );
    throw new Error(
      "pdf-parse module is not installed. Please install it using: npm install pdf-parse"
    );
  }

  // Step 1: Open PDF and try to extract text directly (for text-based PDFs)
  try {
    console.log("📄 Opening PDF and extracting content...");

    // Create a fresh copy of the buffer to avoid any buffer issues
    const pdfBufferCopy = Buffer.from(pdfBuffer);

    // Parse with options for better compatibility
    const data = await pdfParse(pdfBufferCopy, {
      max: 0, // Parse all pages
      version: "v1.10.100", // Use specific version for compatibility
    });

    console.log(
      `📊 PDF parsed: ${data.numpages} page(s), ${
        data.info ? "has metadata" : "no metadata"
      }`
    );

    // Check if PDF contains extractable text
    if (data.text && data.text.trim().length > 50) {
      // PDF is text-based - return extracted text directly
      console.log(
        `✅ PDF contains text. Extracted ${
          data.text.trim().length
        } characters using built-in library`
      );
      return data.text;
    } else {
      // PDF has little or no extractable text - likely contains images (scanned PDF)
      const textLength = data.text ? data.text.trim().length : 0;
      console.log(
        `🖼️ PDF appears to contain images (scanned PDF). Only ${textLength} characters extracted. Converting pages to images and using OCR...`
      );
      return await extractTextFromPDFUsingOCR(pdfBufferCopy);
    }
  } catch (error) {
    console.error("❌ PDF parsing error:", error.message);
    console.error("❌ Error type:", error.constructor.name);

    // Check if it's an XRef error or parsing error (common with scanned/image-based PDFs)
    if (
      error.message &&
      (error.message.includes("XRef") ||
        error.message.includes("bad XRef") ||
        error.message.includes("Invalid PDF") ||
        error.message.includes("Cannot read") ||
        error.message.includes("corrupted") ||
        error.message.includes("Unexpected"))
    ) {
      // PDF is likely scanned/image-based - convert to images and use OCR
      console.log(
        "🖼️ PDF parsing failed (likely contains scanned images). Converting to images and using OCR..."
      );
      try {
        return await extractTextFromPDFUsingOCR(pdfBuffer);
      } catch (ocrError) {
        console.error("❌ OCR extraction failed:", ocrError.message);
        throw new Error(
          "Unable to extract text from PDF. The PDF may be corrupted or poppler is not installed. Please try sending a clear image of the prescription instead."
        );
      }
    }

    // For other errors, try OCR as fallback (PDF might be image-based)
    console.log(
      "⚠️ PDF text extraction error. Attempting OCR (PDF may contain images)..."
    );
    try {
      return await extractTextFromPDFUsingOCR(pdfBuffer);
    } catch (ocrError) {
      console.error("❌ Error parsing PDF:", error.message);
      console.error("❌ OCR fallback also failed:", ocrError.message);
      throw new Error(
        `Unable to extract text from PDF: ${error.message}. Please try sending a clear image of the prescription instead.`
      );
    }
  }
}

/**
 * Extract medicines from prescription text using AI
 */
async function extractMedicinesFromText(prescriptionText) {
  if (!openaiChat || !OPENAI_API_KEY) {
    console.warn("⚠️ OpenAI API key not configured - cannot extract medicines");
    return [];
  }

  try {
    const prompt = `You are a pharmaceutical assistant. Extract all medicine names from the following prescription text. 
Return ONLY a JSON array of medicine names found in the prescription. If no medicines are found, return an empty array.
Do not include dosages, frequencies, or other details - only the medicine names.

Prescription text:
${prescriptionText}

Return format: ["Medicine1", "Medicine2", "Medicine3"]`;

    const completion = await openaiChat.chat.completions.create({
      model: process.env.OPENAI_CHAT_MODEL || "gpt-4o",
      messages: [
        {
          role: "system",
          content:
            "You are a pharmaceutical assistant that extracts medicine names from prescriptions. Always return valid JSON arrays.",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
      temperature: 0.3, // Lower temperature for more consistent extraction
    });

    const responseText = completion.choices[0]?.message?.content || "[]";

    // Try to parse JSON from the response
    let medicines = [];
    try {
      // Remove markdown code blocks if present
      const cleanedResponse = responseText
        .replace(/```json\n?/g, "")
        .replace(/```\n?/g, "")
        .trim();
      medicines = JSON.parse(cleanedResponse);

      // Ensure it's an array
      if (!Array.isArray(medicines)) {
        medicines = [];
      }
    } catch (parseError) {
      console.warn(
        "⚠️ Failed to parse medicines JSON, trying to extract manually:",
        parseError.message
      );
      // Fallback: try to extract medicine names manually using regex
      medicines = extractMedicinesManually(prescriptionText);
    }

    console.log(`✅ Extracted ${medicines.length} medicines:`, medicines);
    return medicines;
  } catch (error) {
    console.error("❌ Error extracting medicines:", error.message);
    // Fallback to manual extraction
    return extractMedicinesManually(prescriptionText);
  }
}

/**
 * Fallback function to manually extract medicine names using common patterns
 */
function extractMedicinesManually(text) {
  const medicines = [];
  const lines = text.split("\n");

  // Common patterns for medicine names (usually capitalized, may contain numbers/letters)
  const medicinePattern = /^[A-Z][a-zA-Z0-9\s\-]+$/;

  for (const line of lines) {
    const trimmed = line.trim();
    // Skip empty lines, dosages, frequencies
    if (
      trimmed.length > 2 &&
      trimmed.length < 50 &&
      !trimmed.match(/^\d+/) && // Doesn't start with number
      !trimmed.match(/\d+\s*(mg|ml|g|tablet|tab|capsule|cap)/i) && // Not a dosage
      !trimmed.match(/(times|once|twice|daily|weekly)/i) && // Not frequency
      medicinePattern.test(trimmed)
    ) {
      medicines.push(trimmed);
    }
  }

  return medicines.slice(0, 10); // Limit to 10 medicines
}

/**
 * Check if user message is selecting a medicine from a previous prescription
 * Returns the medicine name if found, null otherwise
 */
function checkMedicineSelection(messageText, history) {
  // Look for the most recent prescription in history
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (
      msg.type === "prescription" &&
      msg.medicines &&
      Array.isArray(msg.medicines)
    ) {
      const medicines = msg.medicines;
      const lowerText = messageText.toLowerCase().trim();

      // Check if message is a number (medicine index)
      const numberMatch = lowerText.match(/^(\d+)$/);
      if (numberMatch) {
        const index = parseInt(numberMatch[1]) - 1;
        if (index >= 0 && index < medicines.length) {
          return medicines[index];
        }
      }

      // Check if message contains a medicine name
      for (const medicine of medicines) {
        const lowerMedicine = medicine.toLowerCase();
        if (
          lowerText.includes(lowerMedicine) ||
          lowerMedicine.includes(lowerText)
        ) {
          return medicine;
        }
      }
    }
  }

  return null;
}

/**
 * Ask user which medicine they want from the extracted list
 */
async function askUserWhichMedicine(from, medicines, senderName, messageId) {
  if (!medicines || medicines.length === 0) {
    return;
  }

  // Save prescription context to conversation history
  if (!conversationHistory.has(from)) {
    conversationHistory.set(from, []);
  }
  const history = conversationHistory.get(from);
  const messageTimestamp = new Date().toISOString();

  // Add prescription message to history
  history.push({
    role: "user",
    content: `[Prescription sent] Found medicines: ${medicines.join(", ")}`,
    timestamp: messageTimestamp,
    type: "prescription",
    medicines: medicines,
  });

  // Build medicine list message
  let medicineList = "";
  medicines.forEach((medicine, index) => {
    medicineList += `${index + 1}. ${medicine}\n`;
  });

  const responseMessage = `I found the following medicines in your prescription:\n\n${medicineList}\nWhich medicine would you like to order? Please reply with the number or the medicine name.`;

  // Add bot response to history
  history.push({
    role: "assistant",
    content: responseMessage,
    timestamp: messageTimestamp,
  });

  // Keep only last 20 messages
  if (history.length > 20) {
    history.splice(0, history.length - 20);
  }
  conversationHistory.set(from, history);

  // Update contact
  if (!contacts.has(from)) {
    contacts.set(from, {
      name: senderName,
      phoneNumber: from,
      lastMessageTime: messageTimestamp,
      lastCallTime: null,
      unreadCount: 1,
    });
  } else {
    const contactData = contacts.get(from);
    contactData.name = senderName;
    contactData.lastMessageTime = messageTimestamp;
    contactData.unreadCount = (contactData.unreadCount || 0) + 1;
    contacts.set(from, contactData);
  }

  // Notify frontend
  io.emit("new-message", {
    phoneNumber: from,
    message: {
      role: "assistant",
      content: responseMessage,
      timestamp: messageTimestamp,
      type: "prescription_response",
      medicines: medicines,
    },
  });

  // Send response to WhatsApp
  await sendWhatsAppMessage(from, responseMessage);
}

/**
 * Handle incoming WhatsApp message and respond with AI
 */
async function handleIncomingMessage(from, messageText, messageId, senderName) {
  // Check if AI is enabled before responding
  if (!isAIEnabled()) {
    console.log("⚠️ AI is disabled - not responding to message");

    // Still save the message to history and update contact
    if (!conversationHistory.has(from)) {
      conversationHistory.set(from, []);
    }

    const history = conversationHistory.get(from);
    const messageTimestamp = new Date().toISOString();

    history.push({
      role: "user",
      content: messageText,
      timestamp: messageTimestamp,
    });

    // Update contact
    if (!contacts.has(from)) {
      contacts.set(from, {
        name: senderName,
        phoneNumber: from,
        lastMessageTime: messageTimestamp,
        lastCallTime: null,
        unreadCount: 1,
      });
    } else {
      const contactData = contacts.get(from);
      contactData.name = senderName;
      contactData.lastMessageTime = messageTimestamp;
      contactData.unreadCount = (contactData.unreadCount || 0) + 1;
      contacts.set(from, contactData);
    }

    // Notify frontend of new message
    io.emit("new-message", {
      phoneNumber: from,
      message: {
        role: "user",
        content: messageText,
        timestamp: messageTimestamp,
      },
    });

    // Keep only last 20 messages
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }
    conversationHistory.set(from, history);

    return; // Don't respond - AI is disabled
  }

  if (!openaiChat || !OPENAI_API_KEY) {
    console.warn(
      "⚠️ OpenAI API key not configured - cannot respond to messages"
    );
    return;
  }

  try {
    // Get or initialize conversation history for this user
    if (!conversationHistory.has(from)) {
      conversationHistory.set(from, []);
    }

    const history = conversationHistory.get(from);

    // Add user message to history
    const messageTimestamp = new Date().toISOString();
    history.push({
      role: "user",
      content: messageText,
      timestamp: messageTimestamp,
    });

    // Update contact
    if (!contacts.has(from)) {
      contacts.set(from, {
        name: senderName,
        phoneNumber: from,
        lastMessageTime: messageTimestamp,
        lastCallTime: null,
        unreadCount: 1, // New message = unread
      });
    } else {
      const contactData = contacts.get(from);
      contactData.name = senderName; // Update name if changed
      contactData.lastMessageTime = messageTimestamp;
      // Increment unread count for new messages
      contactData.unreadCount = (contactData.unreadCount || 0) + 1;
      contacts.set(from, contactData);
    }

    // Notify frontend of new message
    io.emit("new-message", {
      phoneNumber: from,
      message: {
        role: "user",
        content: messageText,
        timestamp: messageTimestamp,
      },
    });

    // Keep only last 20 messages to avoid token limit (adjust as needed)
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }

    // Check if user is selecting a medicine from a previous prescription
    const selectedMedicine = checkMedicineSelection(messageText, history);
    if (selectedMedicine) {
      messageText = `I would like to order: ${selectedMedicine}. ${messageText}`;
    }

    // Build messages array with system prompt and conversation history
    const messages = [
      {
        role: "system",
        content:
          process.env.PHARMACEUTICAL_SYSTEM_PROMPT ||
          PHARMACEUTICAL_SYSTEM_PROMPT,
      },
      ...history,
    ];

    // Update the last user message with the enhanced text if medicine was selected
    if (selectedMedicine && messages.length > 1) {
      const lastUserMessage = messages[messages.length - 1];
      if (lastUserMessage.role === "user") {
        lastUserMessage.content = messageText;
      }
    }

    // Get AI response using OpenAI Chat API
    const completion = await openaiChat.chat.completions.create({
      model: process.env.OPENAI_CHAT_MODEL || "gpt-4o",
      messages: messages,
    });

    const aiResponse = completion.choices[0]?.message?.content;

    if (aiResponse) {
      console.log(`🤖 AI Response: ${aiResponse}`);

      // Add AI response to history
      const aiResponseTimestamp = new Date().toISOString();
      history.push({
        role: "assistant",
        content: aiResponse,
        timestamp: aiResponseTimestamp,
      });

      // Update conversation history
      conversationHistory.set(from, history);

      // Notify frontend of new AI response
      io.emit("new-message", {
        phoneNumber: from,
        message: {
          role: "assistant",
          content: aiResponse,
          timestamp: aiResponseTimestamp,
        },
      });

      // Send response back to WhatsApp
      await sendWhatsAppMessage(from, aiResponse);
    }
  } catch (error) {
    console.error("❌ Error generating AI response:", error.message);

    // Send error message to user
    await sendWhatsAppMessage(
      from,
      "I apologize, but I'm experiencing technical difficulties. Please try again in a moment or contact our support team directly."
    );
  }
}

/**
 * Send a text message via WhatsApp API
 */
async function sendWhatsAppMessage(to, messageText) {
  const url = `https://graph.facebook.com/v18.0/${process.env.PHONE_NUMBER_ID}/messages`;

  const body = {
    messaging_product: "whatsapp",
    to: to,
    type: "text",
    text: {
      body: messageText,
    },
  };

  try {
    const response = await axios.post(url, body, {
      headers: {
        Authorization: ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
    });

    if (response.data?.messages?.[0]?.id) {
      console.log(`✅ Message sent successfully to ${to}`);
      return { success: true };
    } else {
      const errorMsg =
        response.data?.error?.message || "Unknown error from WhatsApp API";
      console.warn(`⚠️ Message send response:`, response.data);
      return { success: false, error: errorMsg };
    }
  } catch (error) {
    console.error(`❌ Failed to send message to ${to}:`, error.message);
    let errorMessage = error.message;

    if (error.response?.data) {
      console.error("Error details:", error.response.data);
      const whatsappError = error.response.data?.error;
      if (whatsappError) {
        errorMessage =
          whatsappError.message || whatsappError.error_user_msg || errorMessage;
        // Add error code if available
        if (whatsappError.code) {
          errorMessage = `[${whatsappError.code}] ${errorMessage}`;
        }
      }
    }

    return { success: false, error: errorMessage };
  }
}

/**
 * Automatically answers WhatsApp call with AI using OpenAI Realtime API
 * @param {string} callerName - Name of the caller/recipient
 * @param {string} callerNumber - Phone number of the caller/recipient
 * @param {boolean} isOutbound - Whether this is an outbound call we initiated
 */
async function initiateAIAnswer(callerName, callerNumber, isOutbound = false) {
  if (!whatsappOfferSdp || !OPENAI_API_KEY) {
    console.error(
      "Cannot initiate AI answer: Missing WhatsApp SDP or OpenAI API key"
    );
    return;
  }

  try {
    callActive = true;

    // Initialize OpenAI Realtime Client with pharmaceutical industry prompt
    const voiceInstructions =
      process.env.OPENAI_INSTRUCTIONS ||
      process.env.PHARMACEUTICAL_SYSTEM_PROMPT ||
      PHARMACEUTICAL_SYSTEM_PROMPT;

    // Add caller context to the pharmaceutical prompt
    const contextualPrompt = `${voiceInstructions}\n\nYou are currently on a phone call with ${callerName} (${callerNumber}). Keep your responses concise and conversational for voice communication.`;

    openaiClient = new OpenAIRealtimeClient(OPENAI_API_KEY, {
      voice: process.env.OPENAI_VOICE || "alloy",
      temperature: parseFloat(process.env.OPENAI_TEMPERATURE || "0.8"),
      instructions: contextualPrompt,
    });

    // Connect to OpenAI
    await openaiClient.connect();

    let sessionReadyFired = false;
    openaiClient.on("sessionReady", () => {
      if (sessionReadyFired) {
        return; // Prevent duplicate calls
      }
      sessionReadyFired = true;
      console.log("✅ OpenAI session ready");

      // Don't send initial greeting - wait for user to speak first
      // The AI will respond naturally after user speaks
      console.log("🎙️ Waiting for user to speak...");
    });

    openaiClient.on("audio", (audioBuffer) => {
      // Ignore audio if we're in the middle of an interruption
      if (ignoreIncomingAudio) {
        console.log("🔇 Ignoring audio chunk - interruption in progress");
        return;
      }

      // Send AI audio to WhatsApp
      if (callActive && aiAudioSource) {
        isAIResponding = true;
        console.log(
          `🔊 Sending AI audio to WhatsApp (${audioBuffer.length} bytes)`
        );
        sendAudioToWhatsApp(audioBuffer);
      } else {
        console.warn(
          `⚠️ Cannot send audio - callActive: ${callActive}, aiAudioSource: ${!!aiAudioSource}`
        );
      }
    });

    openaiClient.on("transcript", (transcript) => {
      // Only log complete sentences, not deltas
      if (transcript && transcript.length > 10) {
        console.log(`💬 AI: ${transcript}`);
        io.emit("ai-transcript", { speaker: "ai", text: transcript });

        // Store transcript in call log
        if (currentCallId && callLogs.has(currentCallId)) {
          const callLog = callLogs.get(currentCallId);
          callLog.transcripts.push({
            speaker: "ai",
            text: transcript,
            timestamp: new Date().toISOString(),
          });
          callLogs.set(currentCallId, callLog);
        }
      }
    });

    openaiClient.on("responseDone", () => {
      console.log("✅ AI response completed");
      // Wait a bit before marking as not responding to allow audio queue to finish
      // This prevents premature interruption of audio playback
      setTimeout(() => {
        // Only mark as not responding if audio queue is empty or nearly empty
        if (audioQueue.length <= 10) {
          isAIResponding = false;
          console.log("✅ AI response fully completed (audio queue cleared)");
        } else {
          console.log(
            `⏳ Waiting for audio queue to finish (${audioQueue.length} chunks remaining)`
          );
          // Check again in 500ms
          setTimeout(() => {
            isAIResponding = false;
          }, 500);
        }
      }, 200);
    });

    // Also handle speechEnded event for better tracking
    openaiClient.on("speechEnded", () => {
      console.log("🔇 AI speech ended");
      // Additional safeguard - mark as not responding after speech ends
      setTimeout(() => {
        if (audioQueue.length <= 10) {
          isAIResponding = false;
        }
      }, 300);
    });

    openaiClient.on("userSpeechStarted", () => {
      console.log("🎤 User started speaking - interrupting AI immediately");

      // Set flag to ignore incoming audio chunks immediately
      ignoreIncomingAudio = true;

      // Interrupt immediately - no debounce delay
      // Clear any existing debounce timer
      if (interruptionDebounceTimer) {
        clearTimeout(interruptionDebounceTimer);
        interruptionDebounceTimer = null;
      }
      userSpeechStartTime = Date.now();

      // Interrupt AI audio immediately - stop playback and clear queue
      interruptAIAudio();

      // Tell OpenAI to stop generating response immediately (only if actively responding)
      if (openaiClient && openaiClient.isConnected && isAIResponding) {
        try {
          console.log("🛑 Cancelling OpenAI response immediately...");
          openaiClient.send({
            type: "response.cancel",
          });
          // Don't set isAIResponding to false yet - wait for confirmation
        } catch (err) {
          console.warn("⚠️ Error cancelling response:", err.message);
          // Ignore cancellation errors
          isAIResponding = false;
        }
      }

      // Reset the ignore flag after a short delay to allow new responses
      setTimeout(() => {
        ignoreIncomingAudio = false;
      }, 500);
    });

    // Handle response cancellation confirmation
    openaiClient.on("responseCancelled", () => {
      console.log("✅ Response cancellation confirmed by OpenAI");
      isAIResponding = false;
      ignoreIncomingAudio = false;
      // Ensure audio queue is cleared
      audioQueue.length = 0;
    });

    let pendingResponse = false;
    let responseRetryCount = 0;
    const MAX_RESPONSE_RETRIES = 2; // Maximum retries for missed responses

    openaiClient.on("conversationItemCreated", () => {
      // When conversation item is created, start response if one is pending
      if (
        pendingResponse &&
        openaiClient &&
        openaiClient.isConnected &&
        !isAIResponding &&
        callActive
      ) {
        console.log("📤 Creating response after conversation item created...");
        pendingResponse = false;
        responseRetryCount = 0; // Reset retry count on success
        openaiClient.startResponse();
      }
    });

    openaiClient.on("userSpeechStopped", () => {
      console.log("🔇 User stopped speaking");

      // Clear interruption debounce timer if user stopped speaking
      if (interruptionDebounceTimer) {
        clearTimeout(interruptionDebounceTimer);
        interruptionDebounceTimer = null;
      }
      userSpeechStartTime = null;

      // Trigger AI response after user stops speaking
      // Only if not already responding
      if (openaiClient && openaiClient.isConnected && !isAIResponding) {
        console.log("🎙️ Triggering AI response after user speech stopped...");
        // Set flag to create response when conversation item is ready
        pendingResponse = true;

        // Increased fallback timeout for poor network connections (3 seconds instead of 1.5)
        // This gives more time for conversation item to arrive on slow networks
        setTimeout(() => {
          if (
            pendingResponse &&
            openaiClient &&
            openaiClient.isConnected &&
            !isAIResponding &&
            callActive
          ) {
            if (responseRetryCount < MAX_RESPONSE_RETRIES) {
              console.log(
                `📤 Creating response (fallback attempt ${
                  responseRetryCount + 1
                }/${MAX_RESPONSE_RETRIES} - conversation item may not have fired or network is slow)...`
              );
              responseRetryCount++;
              // Retry creating response - don't clear pendingResponse yet
              openaiClient.startResponse();

              // If still pending after another 2 seconds, try once more
              setTimeout(() => {
                if (
                  pendingResponse &&
                  openaiClient &&
                  openaiClient.isConnected &&
                  !isAIResponding &&
                  callActive &&
                  responseRetryCount < MAX_RESPONSE_RETRIES
                ) {
                  console.log(
                    `📤 Retry ${
                      responseRetryCount + 1
                    }: Creating response again...`
                  );
                  responseRetryCount++;
                  openaiClient.startResponse();

                  // Final check after another 2 seconds
                  setTimeout(() => {
                    if (pendingResponse && !isAIResponding && callActive) {
                      console.log(
                        "⚠️ Max retries reached - giving up on response creation"
                      );
                      pendingResponse = false;
                      responseRetryCount = 0;
                    }
                  }, 2000);
                } else if (
                  pendingResponse &&
                  responseRetryCount >= MAX_RESPONSE_RETRIES
                ) {
                  console.log(
                    "⚠️ Max retries reached - giving up on response creation"
                  );
                  pendingResponse = false;
                  responseRetryCount = 0;
                }
              }, 2000);
            } else {
              console.log(
                "⚠️ Max retries reached - giving up on response creation"
              );
              pendingResponse = false;
              responseRetryCount = 0;
            }
          }
        }, 3000); // Increased from 1500ms to 3000ms for poor network resilience
      }
    });

    openaiClient.on("userTranscript", (transcript) => {
      console.log(`User said: ${transcript}`);

      // Store transcript in call log
      if (currentCallId && callLogs.has(currentCallId)) {
        const callLog = callLogs.get(currentCallId);
        callLog.transcripts.push({
          speaker: "user",
          text: transcript,
          timestamp: new Date().toISOString(),
        });
        callLogs.set(currentCallId, callLog);
        io.emit("user-transcript", { speaker: "user", text: transcript });
      }

      // Check for goodbye phrases and end call
      const lowerTranscript = transcript.toLowerCase();
      const goodbyePhrases = [
        "bye",
        "goodbye",
        "good bye",
        "see you",
        "talk to you later",
        "end call",
        "hang up",
        "disconnect",
        "cut the call",
        "end the call",
        "terminate",
        "finish",
        "that's all",
        "thats all",
      ];

      const shouldEndCall = goodbyePhrases.some((phrase) =>
        lowerTranscript.includes(phrase)
      );

      if (shouldEndCall) {
        console.log("👋 User said goodbye - ending call...");

        // Wait a moment for AI to say goodbye, then end call
        setTimeout(async () => {
          if (currentCallId && callActive) {
            console.log("📞 Terminating call...");
            await terminateCall(currentCallId);
          }
        }, 5000); // 5 seconds for AI to respond
      }
    });

    openaiClient.on("error", (error) => {
      console.error("❌ OpenAI error:", error);
    });

    // Setup WhatsApp WebRTC connection
    // For outbound calls, we may already have the peer connection
    if (!isOutbound || !whatsappPc) {
      whatsappPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    }

    // Create an audio source for sending AI audio to WhatsApp
    // For outbound calls, aiAudioSource should already be set from pendingOutboundCalls
    if (!aiAudioSource) {
      aiAudioSource = new nonstandard.RTCAudioSource();
      const aiAudioTrack = aiAudioSource.createTrack();
      const aiMediaStream = new MediaStream([aiAudioTrack]);
      whatsappPc.addTrack(aiAudioTrack, aiMediaStream);
      console.log("🎤 AI audio track created and added to WebRTC connection");
    } else {
      console.log("🎤 Using existing AI audio source from outbound call");
    }

    whatsappPc.ontrack = async (event) => {
      if (!whatsappPc) return; // Guard against cleanup
      console.log("📞 Audio track received from WhatsApp");
      console.log("Track details:", {
        id: event.track.id,
        kind: event.track.kind,
        enabled: event.track.enabled,
        readyState: event.track.readyState,
        muted: event.track.muted,
      });

      // Add track to stream
      if (!whatsappStream) {
        whatsappStream = new MediaStream();
      }
      if (!whatsappStream.getTrackById(event.track.id)) {
        whatsappStream.addTrack(event.track);
      }

      // Process audio for OpenAI
      if (event.track.readyState === "live" && !event.track.muted) {
        console.log("✅ Audio track is live, processing...");
        await processWhatsAppAudioForOpenAI(whatsappStream);
      } else {
        console.log("⏳ Waiting for audio track to become live...");

        // Wait for track to become live
        event.track.onended = () => {
          console.log("Audio track ended");
        };
        event.track.onmute = () => {
          console.log("Audio track muted");
        };
        event.track.onunmute = async () => {
          console.log("Audio track unmuted, processing...");
          await processWhatsAppAudioForOpenAI(whatsappStream);
        };

        // Check if track becomes live
        const checkTrack = setInterval(() => {
          if (event.track.readyState === "live" && !event.track.muted) {
            console.log("✅ Audio track became live, processing...");
            clearInterval(checkTrack);
            processWhatsAppAudioForOpenAI(whatsappStream);
          }
        }, 100);

        // Stop checking after 10 seconds
        setTimeout(() => {
          clearInterval(checkTrack);
          // Try one more time even if not live
          if (event.track.readyState !== "ended") {
            console.log(
              "⚠️ Attempting to process audio even if track state is not ideal..."
            );
            processWhatsAppAudioForOpenAI(whatsappStream);
          }
        }, 10000);
      }
    };

    // Check for existing tracks (in case track arrived before handler was set)
    setTimeout(async () => {
      const receivers = whatsappPc.getReceivers();
      console.log(
        `Checking for existing audio tracks: ${receivers.length} receivers found`
      );

      for (const receiver of receivers) {
        if (
          receiver.track &&
          receiver.track.kind === "audio" &&
          receiver.track.readyState === "live"
        ) {
          console.log("✅ Found existing live audio track, processing...");
          if (!whatsappStream) {
            whatsappStream = new MediaStream();
          }
          if (!whatsappStream.getTrackById(receiver.track.id)) {
            whatsappStream.addTrack(receiver.track);
          }
          await processWhatsAppAudioForOpenAI(whatsappStream);
          break;
        }
      }
    }, 1000);

    if (isOutbound) {
      // For outbound calls: We already sent the offer, now we received the answer
      // Set the answer as remote description (we already have local description from the offer)
      await whatsappPc.setRemoteDescription(
        new RTCSessionDescription({
          type: "answer",
          sdp: whatsappOfferSdp,
        })
      );
      console.log(
        "WhatsApp answer SDP set as remote description (outbound call)."
      );

      // Connection is established, start AI
      console.log("✅ Outbound call connected! AI is now active.");
      io.emit("ai-call-started", { callerName, callerNumber });

      // Don't start response immediately - wait for user to speak first
      // The response will be triggered when user stops speaking (see userSpeechStopped handler)
      console.log("🎙️ Waiting for user to speak...");
    } else {
      // For incoming calls: We receive offer, create answer and send it
      await whatsappPc.setRemoteDescription(
        new RTCSessionDescription({
          type: "offer",
          sdp: whatsappOfferSdp,
        })
      );
      console.log(
        "WhatsApp offer SDP set as remote description (incoming call)."
      );

      // Create answer
      const answer = await whatsappPc.createAnswer();
      // Set local description with the answer (WebRTC handles setup attribute automatically)
      await whatsappPc.setLocalDescription(answer);

      // Use the answer SDP as-is for WhatsApp
      // WebRTC automatically sets the correct setup attribute based on the offer
      const finalSdp = answer.sdp;
      console.log("AI answer SDP created.");

      // Accept the call
      const preAcceptSuccess = await answerCallToWhatsApp(
        currentCallId,
        finalSdp,
        "pre_accept"
      );

      if (preAcceptSuccess) {
        // Accept call immediately (no delay)
        const acceptSuccess = await answerCallToWhatsApp(
          currentCallId,
          finalSdp,
          "accept"
        );
        if (acceptSuccess) {
          console.log("✅ Call accepted! AI is now active.");
          io.emit("ai-call-started", { callerName, callerNumber });

          // Don't start response immediately - wait for user to speak first
          // The response will be triggered when user stops speaking (see userSpeechStopped handler)
          console.log("🎙️ Waiting for user to speak...");
        } else {
          console.error("❌ Failed to accept call");
          cleanupAICall();
        }
      } else {
        console.error("❌ Pre-accept failed");
        cleanupAICall();
      }
    }
  } catch (error) {
    console.error("❌ Error initiating AI answer:", error);
    cleanupAICall();
  }
}

/**
 * Process WhatsApp audio stream and send to OpenAI Realtime API
 */
async function processWhatsAppAudioForOpenAI(audioStream) {
  // Prevent multiple processing
  if (aiAudioSink) {
    console.log("⚠️ Audio sink already exists, skipping duplicate processing");
    return;
  }

  const audioTracks = audioStream.getAudioTracks();
  if (audioTracks.length === 0) {
    console.warn("⚠️ No audio tracks in WhatsApp stream");
    return;
  }

  console.log(
    `🔄 Processing WhatsApp audio for OpenAI... Found ${audioTracks.length} audio track(s)`
  );

  // Use RTCAudioSink to capture audio from WhatsApp
  const audioTrack = audioTracks[0];

  console.log("Audio track state:", {
    id: audioTrack.id,
    enabled: audioTrack.enabled,
    readyState: audioTrack.readyState,
    muted: audioTrack.muted,
  });

  if (audioTrack.readyState !== "live") {
    console.warn("⚠️ Audio track is not live yet, waiting...");
    audioTrack.onended = () => console.log("Audio track ended");
    audioTrack.onmute = () => console.log("Audio track muted");
    audioTrack.onunmute = () => {
      console.log("Audio track unmuted, creating sink...");
      createAudioSink(audioTrack);
    };

    // Try again after a short delay
    setTimeout(() => {
      if (audioTrack.readyState === "live" && !audioTrack.muted) {
        createAudioSink(audioTrack);
      }
    }, 500);
    return;
  }

  createAudioSink(audioTrack);
}

function createAudioSink(audioTrack) {
  if (aiAudioSink) {
    console.log("⚠️ Audio sink already exists");
    return;
  }

  try {
    aiAudioSink = new nonstandard.RTCAudioSink(audioTrack);
    console.log("✅ RTCAudioSink created successfully");

    let audioChunkCount = 0;
    let lastLogTime = Date.now();

    // Listen for audio data from WhatsApp
    aiAudioSink.ondata = (data) => {
      if (!openaiClient || !openaiClient.isConnected || !callActive) {
        if (audioChunkCount % 100 === 0) {
          console.log(
            "⚠️ Skipping audio - OpenAI not ready or call not active"
          );
        }
        return;
      }

      try {
        // data.samples is an Int16Array of audio samples
        // data.sampleRate is the sample rate (typically 48000 for WebRTC)
        const { samples, sampleRate } = data;

        audioChunkCount++;
        const now = Date.now();

        // Log every 2 seconds
        if (now - lastLogTime > 2000) {
          console.log(
            `🎤 Processing audio chunk #${audioChunkCount}, samples: ${samples.length}, sampleRate: ${sampleRate}, OpenAI connected: ${openaiClient.isConnected}`
          );
          lastLogTime = now;
        }

        if (!samples || samples.length === 0) {
          return;
        }

        // OpenAI expects PCM16 at 24kHz
        // Resample from WebRTC rate (48kHz) to OpenAI rate (24kHz)
        const resampledSamples = resampleAudioFromWebRTC(
          samples,
          sampleRate,
          SAMPLE_RATE_OPENAI
        );

        // Convert Int16Array to Buffer for OpenAI
        const buffer = Buffer.from(resampledSamples.buffer);

        // Send to OpenAI Realtime API
        if (openaiClient && openaiClient.isConnected) {
          openaiClient.sendAudio(buffer);
        } else {
          console.warn("⚠️ OpenAI client not connected, cannot send audio");
        }
      } catch (err) {
        console.error("❌ Error processing WhatsApp audio:", err.message);
        console.error(err.stack);
      }
    };

    console.log(
      "✅ Audio capture from WhatsApp started! Listening for audio data..."
    );
  } catch (error) {
    console.error("❌ Error creating RTCAudioSink:", error.message);
    console.error(error.stack);
    aiAudioSink = null;
  }
}

/**
 * Resample audio from higher rate to lower rate (e.g., 48kHz → 24kHz)
 */
function resampleAudioFromWebRTC(samples, inputSampleRate, outputSampleRate) {
  const ratio = outputSampleRate / inputSampleRate;
  const outputLength = Math.floor(samples.length * ratio);
  const resampled = new Int16Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i / ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, samples.length - 1);
    const t = srcIndex - srcIndexFloor;

    // Linear interpolation
    const sample1 = samples[srcIndexFloor];
    const sample2 = samples[srcIndexCeil];
    resampled[i] = Math.round(sample1 + (sample2 - sample1) * t);
  }

  return resampled;
}

// Audio buffer for accumulating samples
let audioSampleBuffer = [];
const SAMPLE_RATE_OPENAI = 24000; // OpenAI sends at 24kHz
const SAMPLE_RATE_WEBRTC = 48000; // WebRTC typically uses 48kHz
const CHANNELS = 1; // Mono
const BYTES_PER_SAMPLE = 2; // 16-bit = 2 bytes

/**
 * Simple linear resampling from 24kHz to 48kHz
 */
function resampleAudio(inputBuffer, inputSampleRate, outputSampleRate) {
  const ratio = outputSampleRate / inputSampleRate;
  const inputLength = inputBuffer.length / BYTES_PER_SAMPLE;
  const outputLength = Math.floor(inputLength * ratio);
  const outputBuffer = Buffer.allocUnsafe(outputLength * BYTES_PER_SAMPLE);

  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i / ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, inputLength - 1);
    const t = srcIndex - srcIndexFloor;

    // Linear interpolation
    const sample1 = inputBuffer.readInt16LE(srcIndexFloor * BYTES_PER_SAMPLE);
    const sample2 = inputBuffer.readInt16LE(srcIndexCeil * BYTES_PER_SAMPLE);
    const interpolated = Math.round(sample1 + (sample2 - sample1) * t);

    outputBuffer.writeInt16LE(interpolated, i * BYTES_PER_SAMPLE);
  }

  return outputBuffer;
}

// Audio queue for smooth playback
let audioQueue = [];
let isPlayingAudio = false;
let audioChunkInterval = null;
const MAX_AUDIO_QUEUE_SIZE = 1000; // Maximum queue size to prevent memory issues
const MIN_AUDIO_QUEUE_SIZE = 5; // Minimum buffer size for smooth playback on poor networks

/**
 * Send audio buffer from OpenAI to WhatsApp
 */
function sendAudioToWhatsApp(audioBuffer) {
  if (!aiAudioSource || !whatsappPc || !callActive) {
    return;
  }

  try {
    // OpenAI sends PCM16 at 24kHz, WebRTC needs 48kHz
    // Resample the audio
    const resampledAudio = resampleAudio(
      audioBuffer,
      SAMPLE_RATE_OPENAI,
      SAMPLE_RATE_WEBRTC
    );

    // Convert buffer to Int16Array for RTCAudioSource
    const samples = new Int16Array(resampledAudio.length / BYTES_PER_SAMPLE);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = resampledAudio.readInt16LE(i * BYTES_PER_SAMPLE);
    }

    // Process in chunks (10ms = 480 samples at 48kHz)
    const samplesPerChunk = SAMPLE_RATE_WEBRTC / 100;

    for (let i = 0; i < samples.length; i += samplesPerChunk) {
      let chunk = samples.slice(i, i + samplesPerChunk);

      // Ensure chunk is the right size (pad if needed)
      if (chunk.length !== samplesPerChunk) {
        const paddedChunk = new Int16Array(samplesPerChunk);
        paddedChunk.set(chunk, 0);
        chunk = paddedChunk;
      }

      // Add to queue instead of sending immediately
      // Prevent queue from growing too large (memory protection)
      if (audioQueue.length < MAX_AUDIO_QUEUE_SIZE) {
        audioQueue.push(chunk);
      } else {
        console.warn(
          `⚠️ Audio queue full (${audioQueue.length} chunks) - dropping chunk to prevent memory issues`
        );
        // Drop oldest chunks if queue is too large (network is very slow)
        if (audioQueue.length > MAX_AUDIO_QUEUE_SIZE * 1.5) {
          const chunksToRemove = Math.floor(MAX_AUDIO_QUEUE_SIZE * 0.3);
          audioQueue.splice(0, chunksToRemove);
          console.warn(`⚠️ Removed ${chunksToRemove} old chunks from queue`);
        }
      }
    }

    // Start playing if not already playing and we have enough buffered
    if (!isPlayingAudio && audioQueue.length >= MIN_AUDIO_QUEUE_SIZE) {
      startAudioPlayback();
    }
  } catch (error) {
    console.error("❌ Error sending audio to WhatsApp:", error.message);
  }
}

/**
 * Start smooth audio playback from queue
 */
function startAudioPlayback() {
  if (isPlayingAudio || !callActive) return;

  isPlayingAudio = true;

  // Send audio chunks at a consistent rate (every 10ms)
  audioChunkInterval = setInterval(() => {
    if (!callActive || !aiAudioSource) {
      if (audioQueue.length === 0 && isPlayingAudio) {
        stopAudioPlayback();
      }
      return;
    }

    // For poor network conditions, maintain a minimum buffer before playing
    // This prevents audio dropouts when network is slow
    // BUT: Skip this check if we're interrupting (user is speaking)
    if (
      audioQueue.length < MIN_AUDIO_QUEUE_SIZE &&
      isAIResponding &&
      !ignoreIncomingAudio
    ) {
      // Wait for more audio chunks before starting playback
      return;
    }

    if (audioQueue.length === 0) {
      if (isPlayingAudio) {
        stopAudioPlayback();
      }
      return;
    }

    const chunk = audioQueue.shift();

    try {
      aiAudioSource.onData({
        samples: chunk,
        sampleRate: SAMPLE_RATE_WEBRTC,
      });
    } catch (err) {
      console.error("❌ Error playing audio chunk:", err.message);
      stopAudioPlayback();
    }
  }, 10); // 10ms interval for smooth playback
}

/**
 * Stop audio playback
 */
function stopAudioPlayback() {
  isPlayingAudio = false;
  if (audioChunkInterval) {
    clearInterval(audioChunkInterval);
    audioChunkInterval = null;
  }
}

/**
 * Interrupt AI audio (for turn detection)
 */
function interruptAIAudio() {
  // Stop current playback
  stopAudioPlayback();

  // Clear the audio queue immediately
  audioQueue = [];

  console.log("🛑 AI audio interrupted - queue cleared");
}

/**
 * Cleanup AI call resources
 */
function cleanupAICall() {
  callActive = false;

  // Stop audio playback
  stopAudioPlayback();
  audioQueue = [];

  // Clear interruption debounce state
  if (interruptionDebounceTimer) {
    clearTimeout(interruptionDebounceTimer);
    interruptionDebounceTimer = null;
  }
  userSpeechStartTime = null;
  ignoreIncomingAudio = false; // Reset ignore flag on cleanup

  if (aiAudioSink) {
    try {
      aiAudioSink.stop();
    } catch (e) {
      // Ignore errors on stop
    }
    aiAudioSink = null;
  }

  if (openaiClient) {
    openaiClient.close();
    openaiClient = null;
  }

  if (whatsappPc) {
    whatsappPc.close();
    whatsappPc = null;
  }

  if (aiAudioSource) {
    aiAudioSource = null;
  }

  // Clean up pending outbound calls
  if (currentCallId) {
    pendingOutboundCalls.delete(currentCallId);
  }

  whatsappStream = null;
  whatsappOfferSdp = null;
  currentCallId = null;

  console.log("🧹 AI call resources cleaned up");
}

/**
 * Initiates WebRTC between browser and WhatsApp once both SDP offers are received.
 * (Legacy function - kept for backward compatibility)
 */
async function initiateWebRTCBridge() {
  // This function requires browser interaction
  // For AI auto-answer, use initiateAIAnswer() instead
  // Check if we should handle this via AI instead
  if (isAIEnabled() && whatsappOfferSdp) {
    console.warn("AI Auto-Answer is enabled. Use initiateAIAnswer() instead.");
    return;
  }

  // Check if we have the required data
  if (!browserOfferSdp) {
    console.warn("Missing browser SDP offer for WebRTC bridge.");
    return;
  }

  // For incoming calls, we need whatsappOfferSdp; for outbound calls, we already have whatsappPc
  if (!whatsappOfferSdp && !whatsappPc) {
    console.warn(
      "Missing WhatsApp SDP data for WebRTC bridge. Both whatsappOfferSdp and whatsappPc are missing."
    );
    return;
  }

  // --- Setup browser peer connection ---
  browserPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  browserStream = new MediaStream();

  browserPc.ontrack = (event) => {
    console.log("Audio track received from browser.");
    event.streams[0]
      .getTracks()
      .forEach((track) => browserStream.addTrack(track));
  };

  browserPc.onicecandidate = (event) => {
    if (event.candidate) {
      console.log("📤 Sending ICE candidate to browser");
      browserSocket.emit("browser-candidate", event.candidate);
    } else {
      console.log("✅ All ICE candidates gathered for browser");
    }
  };

  // Monitor browser connection state
  browserPc.oniceconnectionstatechange = () => {
    if (!browserPc) return; // Guard against cleanup
    console.log(
      `🔌 Browser ICE connection state: ${browserPc.iceConnectionState}`
    );
    if (
      browserPc.iceConnectionState === "failed" ||
      browserPc.iceConnectionState === "disconnected"
    ) {
      console.warn("⚠️ Browser WebRTC connection failed or disconnected");
    }
  };

  browserPc.onconnectionstatechange = () => {
    if (!browserPc) return; // Guard against cleanup
    console.log(`🔗 Browser connection state: ${browserPc.connectionState}`);
  };

  await browserPc.setRemoteDescription(
    new RTCSessionDescription({
      type: "offer",
      sdp: browserOfferSdp,
    })
  );
  console.log("Browser offer SDP set as remote description.");

  // Wait for browser tracks to arrive (needed for outbound calls to replace dummy track)
  const browserTrackPromise = new Promise((resolve) => {
    // Check if tracks already exist
    if (browserStream && browserStream.getTracks().length > 0) {
      resolve();
      return;
    }

    // Wait for tracks
    const timeout = setTimeout(() => {
      console.warn("Timeout waiting for browser tracks. Continuing anyway.");
      resolve();
    }, 5000);

    const originalOntrack = browserPc.ontrack;
    browserPc.ontrack = (event) => {
      if (originalOntrack) originalOntrack(event);
      if (browserStream.getTracks().length > 0) {
        clearTimeout(timeout);
        resolve();
      }
    };
  });

  // --- Setup WhatsApp peer connection ---
  // Check if WhatsApp peer connection already exists (outbound call)
  const isOutboundCall = whatsappPc !== null;

  let waTrackPromise;

  if (!isOutboundCall) {
    // Incoming call - create new WhatsApp peer connection
    whatsappPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    // Monitor WhatsApp connection state
    whatsappPc.oniceconnectionstatechange = () => {
      if (!whatsappPc) return; // Guard against cleanup
      console.log(
        `🔌 WhatsApp ICE connection state: ${whatsappPc.iceConnectionState}`
      );
      if (
        whatsappPc.iceConnectionState === "failed" ||
        whatsappPc.iceConnectionState === "disconnected"
      ) {
        console.warn("⚠️ WhatsApp WebRTC connection failed or disconnected");
      }
    };

    whatsappPc.onconnectionstatechange = () => {
      if (!whatsappPc) return; // Guard against cleanup
      console.log(
        `🔗 WhatsApp connection state: ${whatsappPc.connectionState}`
      );
    };

    whatsappPc.onicecandidate = (event) => {
      if (event.candidate) {
        console.log("📤 ICE candidate from WhatsApp peer connection");
      } else {
        console.log("✅ All ICE candidates gathered for WhatsApp");
      }
    };

    waTrackPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject("Timed out waiting for WhatsApp track"),
        10000
      );
      whatsappPc.ontrack = (event) => {
        clearTimeout(timeout);
        console.log("Audio track received from WhatsApp.");
        whatsappStream = event.streams[0];
        resolve();
      };
    });

    await whatsappPc.setRemoteDescription(
      new RTCSessionDescription({
        type: "offer",
        sdp: whatsappOfferSdp,
      })
    );
    console.log("WhatsApp offer SDP set as remote description.");
  } else {
    // Outbound call - WhatsApp peer connection already exists with answer set
    console.log("Using existing WhatsApp peer connection (outbound call).");

    // Ensure we have whatsappStream set up
    if (!whatsappStream) {
      whatsappStream = new MediaStream();
    }

    // Check if we already have tracks (they might have arrived before browser connected)
    const existingTracks = whatsappStream.getTracks().length > 0;
    const receiversWithTracks = whatsappPc
      .getReceivers()
      .filter((rec) => rec.track && rec.track.readyState === "live");

    if (existingTracks || receiversWithTracks.length > 0) {
      // Already have tracks - add them to stream if not already there
      if (!existingTracks && receiversWithTracks.length > 0) {
        receiversWithTracks.forEach((rec) => {
          if (rec.track && !whatsappStream.getTrackById(rec.track.id)) {
            whatsappStream.addTrack(rec.track);
          }
        });
      }
      console.log("WhatsApp audio tracks already available for outbound call.");
      waTrackPromise = Promise.resolve();
    } else {
      // Wait for tracks with a timeout
      waTrackPromise = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.warn(
            "Timeout waiting for WhatsApp tracks. Connection may still work if tracks arrive later."
          );
          resolve(); // Resolve instead of reject to allow connection to continue
        }, 5000); // Shorter timeout for outbound calls

        // Don't overwrite existing handler if one exists
        const originalHandler = whatsappPc.ontrack;
        whatsappPc.ontrack = (event) => {
          clearTimeout(timeout);
          console.log("Audio track received from WhatsApp (outbound call).");
          if (!whatsappStream) whatsappStream = new MediaStream();
          event.streams[0].getTracks().forEach((track) => {
            if (!whatsappStream.getTrackById(track.id)) {
              whatsappStream.addTrack(track);
            }
          });
          // Call original handler if it exists
          if (originalHandler) {
            originalHandler(event);
          }
          resolve();
        };
      });
    }
  }

  // Wait for browser tracks to arrive before forwarding (important for outbound calls)
  try {
    await browserTrackPromise;
    console.log("Browser audio tracks received and ready.");
  } catch (error) {
    console.warn("Error waiting for browser tracks:", error);
    // Continue anyway - might still work
  }

  // IMPORTANT: Add browser tracks to WhatsApp BEFORE creating answer
  // Forward browser mic to WhatsApp
  if (isOutboundCall) {
    // For outbound calls, replace the dummy track with browser track
    // Get the first browser audio track
    const browserTrack = browserStream?.getAudioTracks()[0];
    if (browserTrack) {
      // Find the sender that has the dummy audio track
      const senders = whatsappPc.getSenders();
      const audioSender = senders.find(
        (sender) =>
          sender.track &&
          sender.track.kind === "audio" &&
          sender.track.readyState === "live"
      );

      if (audioSender) {
        try {
          // Replace the dummy track with browser audio track
          await audioSender.replaceTrack(browserTrack);
          console.log(
            "✅ Replaced dummy track with browser audio track for WhatsApp."
          );
        } catch (error) {
          console.error("❌ Error replacing track:", error);
          // Fallback: try removing old track and adding new one
          try {
            whatsappPc.removeTrack(audioSender);
            whatsappPc.addTrack(browserTrack, browserStream);
            console.log(
              "✅ Fallback: Removed dummy track and added browser audio to WhatsApp."
            );
          } catch (fallbackError) {
            console.error("❌ Fallback also failed:", fallbackError);
          }
        }
      } else {
        // No sender found, try adding track directly
        console.warn(
          "⚠️ No audio sender found, attempting to add browser track directly."
        );
        try {
          whatsappPc.addTrack(browserTrack, browserStream);
          console.log("✅ Added browser audio track to WhatsApp.");
        } catch (error) {
          console.error("❌ Failed to add browser track:", error);
        }
      }
    } else {
      console.warn(
        "⚠️ No browser audio track available to forward to WhatsApp."
      );
    }
  } else {
    // For incoming calls, just add tracks normally
    browserStream?.getAudioTracks().forEach((track) => {
      whatsappPc.addTrack(track, browserStream);
    });
    console.log("✅ Forwarded browser audio to WhatsApp.");
  }

  // Wait for WhatsApp to send audio
  try {
    await waTrackPromise;
  } catch (error) {
    console.warn("Error waiting for WhatsApp tracks:", error);
    // Continue anyway - tracks might arrive later
  }

  // Forward WhatsApp audio to browser
  if (whatsappStream && whatsappStream.getAudioTracks().length > 0) {
    whatsappStream.getAudioTracks().forEach((track) => {
      try {
        browserPc.addTrack(track, whatsappStream);
        console.log(
          `✅ Added WhatsApp audio track to browser: ${track.id}, state: ${track.readyState}`
        );
      } catch (error) {
        console.error(`❌ Error adding WhatsApp track to browser:`, error);
      }
    });
    console.log("✅ Forwarded WhatsApp audio to browser.");
  } else {
    console.warn("⚠️ No WhatsApp audio tracks available to forward to browser");

    // Set up handler for when tracks arrive later
    if (whatsappPc) {
      const originalOntrack = whatsappPc.ontrack;
      whatsappPc.ontrack = (event) => {
        if (originalOntrack) originalOntrack(event);
        if (event.track.kind === "audio") {
          console.log(
            "📞 WhatsApp audio track received, forwarding to browser..."
          );
          try {
            browserPc.addTrack(event.track, event.streams[0]);
            console.log("✅ Forwarded WhatsApp audio track to browser");
          } catch (error) {
            console.error("❌ Error forwarding track to browser:", error);
          }
        }
      };
    }
  }

  // --- Create SDP answers for both peers ---
  // IMPORTANT: Ensure tracks are added before creating answers
  console.log(
    `📊 Before creating answers - Browser tracks: ${
      browserStream?.getAudioTracks().length || 0
    }, WhatsApp tracks: ${whatsappStream?.getAudioTracks().length || 0}`
  );

  const browserAnswer = await browserPc.createAnswer();
  await browserPc.setLocalDescription(browserAnswer);
  browserSocket.emit("browser-answer", browserAnswer.sdp);
  console.log("Browser answer SDP created and sent.");

  if (!isOutboundCall) {
    // For incoming calls, create answer for WhatsApp
    // Ensure browser tracks are added to WhatsApp before creating answer
    if (browserStream && browserStream.getAudioTracks().length > 0) {
      const browserTracks = browserStream.getAudioTracks();
      console.log(
        `📤 Adding ${browserTracks.length} browser track(s) to WhatsApp before creating answer`
      );
      browserTracks.forEach((track) => {
        if (!whatsappPc.getSenders().some((s) => s.track === track)) {
          whatsappPc.addTrack(track, browserStream);
        }
      });
    }

    const waAnswer = await whatsappPc.createAnswer();
    await whatsappPc.setLocalDescription(waAnswer);
    const finalWaSdp = waAnswer.sdp.replace(
      "a=setup:actpass",
      "a=setup:active"
    );
    console.log("WhatsApp answer SDP prepared.");

    // Send pre-accept, and only proceed with accept if successful
    const preAcceptSuccess = await answerCallToWhatsApp(
      currentCallId,
      finalWaSdp,
      "pre_accept"
    );

    if (preAcceptSuccess) {
      setTimeout(async () => {
        const acceptSuccess = await answerCallToWhatsApp(
          currentCallId,
          finalWaSdp,
          "accept"
        );
        if (acceptSuccess && browserSocket) {
          browserSocket.emit("start-browser-timer");
        }
      }, 1000);
    } else {
      console.error("Pre-accept failed. Aborting accept step.");
    }
  } else {
    // For outbound calls, WhatsApp connection is already established
    // Just start the browser timer
    console.log("Outbound call already connected. Starting browser timer.");
    if (browserSocket) {
      browserSocket.emit("start-browser-timer");
    }
  }

  // Reset session state
  browserOfferSdp = null;
  whatsappOfferSdp = null;
}

/**
 * Sends "pre-accept" or "accept" response with SDP to WhatsApp API.
 */
async function answerCallToWhatsApp(callId, sdp, action) {
  const body = {
    messaging_product: "whatsapp",
    call_id: callId,
    action,
    session: { sdp_type: "answer", sdp },
  };

  try {
    const response = await axios.post(WHATSAPP_API_URL, body, {
      headers: {
        Authorization: ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
    });

    const success = response.data?.success === true;

    if (success) {
      console.log(`Successfully sent '${action}' to WhatsApp.`);
      return true;
    } else {
      console.warn(`WhatsApp '${action}' response was not successful.`);
      return false;
    }
  } catch (error) {
    console.error(`Failed to send '${action}' to WhatsApp:`, error.message);
    return false;
  }
}

/**
 * Make an outbound call to a WhatsApp number
 * @param {string} to - WhatsApp number in E.164 format (e.g., "923172547900")
 * @param {object} options - Optional parameters (callerName, etc.)
 * @returns {Promise<object>} - Call response with call_id
 */
async function makeOutboundCall(to, options = {}) {
  // WhatsApp API requires a session parameter with SDP offer for all outbound calls
  // Always create a peer connection and SDP offer, regardless of whether AI will handle it
  let outboundPc = null;
  let offerSdp = null;
  let tempAudioSource = null; // Declare outside if block

  // Create WebRTC offer for outbound call (required by WhatsApp API)
  outboundPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  if (isAIEnabled()) {
    // Create audio source for AI - store it globally for later use
    tempAudioSource = new nonstandard.RTCAudioSource();
    const aiAudioTrack = tempAudioSource.createTrack();
    const aiMediaStream = new MediaStream([aiAudioTrack]);
    outboundPc.addTrack(aiAudioTrack, aiMediaStream);
  } else {
    // For human-handled calls, add a dummy audio track to create valid SDP
    // We'll replace this with actual audio when browser connects
    const dummyAudioSource = new nonstandard.RTCAudioSource();
    const dummyAudioTrack = dummyAudioSource.createTrack();
    const dummyMediaStream = new MediaStream([dummyAudioTrack]);
    const sender = outboundPc.addTrack(dummyAudioTrack, dummyMediaStream);
    // Store the sender so we can replace the track later with browser audio
    tempAudioSource = { sender: sender, dummyTrack: dummyAudioTrack };
  }

  // Create offer (required by WhatsApp API)
  const offer = await outboundPc.createOffer();
  await outboundPc.setLocalDescription(offer);
  offerSdp = offer.sdp;

  // Prepare call request body
  const body = {
    messaging_product: "whatsapp",
    to: to,
    type: "voice",
    session: {
      sdp_type: "offer",
      sdp: offerSdp,
    },
  };

  try {
    console.log(`📞 Initiating outbound call to ${to}...`);

    const response = await axios.post(WHATSAPP_API_URL, body, {
      headers: {
        Authorization: ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
    });

    if (response.data?.success === true && response.data?.calls?.[0]?.id) {
      const callId = response.data.calls[0].id;
      console.log(`✅ Outbound call initiated! Call ID: ${callId}`);

      // Store for handling answer
      currentCallId = callId;

      // Always store peer connection and call details (required for handling the answer)
      if (outboundPc && offerSdp) {
        pendingOutboundCalls.set(callId, {
          pc: outboundPc,
          offerSdp: offerSdp,
          to: to,
          callerName: options.callerName,
          audioSource: tempAudioSource || null, // Store the audio source if AI is handling, or sender for browser
          isAICall: isAIEnabled(), // Track if this is an AI call
        });
      }

      return {
        success: true,
        call_id: callId,
        message: "Call initiated successfully",
      };
    } else {
      console.warn(`⚠️ Outbound call response:`, response.data);
      return {
        success: false,
        error: response.data?.error || "Unknown error",
      };
    }
  } catch (error) {
    console.error(
      `❌ Failed to initiate outbound call to ${to}:`,
      error.message
    );
    if (error.response?.data) {
      console.error("Error details:", error.response.data);
    }
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * API endpoint to make outbound calls
 */
app.post("/api/call/make", async (req, res) => {
  try {
    const { to, callerName } = req.body;

    if (!to) {
      return res.status(400).json({
        success: false,
        error: "Missing required parameter: 'to' (recipient WhatsApp number)",
      });
    }

    // Validate phone number format (should be E.164 without +)
    const phoneNumber = to.replace(/[^0-9]/g, ""); // Remove non-digits

    if (phoneNumber.length < 10) {
      return res.status(400).json({
        success: false,
        error: "Invalid phone number format",
      });
    }

    const result = await makeOutboundCall(phoneNumber, { callerName });

    if (result.success) {
      // Initiate AI call setup when recipient answers
      // This will be triggered via webhook when call connects
      console.log(`📞 Waiting for ${phoneNumber} to answer...`);

      res.json({
        success: true,
        call_id: result.call_id,
        message: `Call initiated to ${phoneNumber}. Waiting for answer...`,
      });
    } else {
      res.status(500).json({
        success: false,
        error: result.error,
      });
    }
  } catch (error) {
    console.error("Error in /api/call/make:", error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * Rejects the current WhatsApp call.
 * Returns WhatsApp API response.
 */
async function rejectCall(callId) {
  const body = {
    messaging_product: "whatsapp",
    call_id: callId,
    action: "reject",
  };

  try {
    const response = await axios.post(WHATSAPP_API_URL, body, {
      headers: {
        Authorization: ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
    });

    const success = response.data?.success === true;

    if (success) {
      console.log(`Call ${callId} successfully rejected.`);
    } else {
      console.warn(`Call ${callId} reject response was not successful.`);
    }

    return response.data;
  } catch (error) {
    console.error(`Failed to reject call ${callId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Terminate WhatsApp call.
 * Returns WhatsApp API response.
 */
async function terminateCall(callId) {
  const body = {
    messaging_product: "whatsapp",
    call_id: callId,
    action: "terminate",
  };

  try {
    const response = await axios.post(WHATSAPP_API_URL, body, {
      headers: {
        Authorization: ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
    });

    const success = response.data?.success === true;

    if (success) {
      console.log(`Call ${callId} successfully terminated.`);
    } else {
      console.warn(`Call ${callId} terminate response was not successful.`);
    }

    return response.data;
  } catch (error) {
    console.error(`Failed to terminate call ${callId}:`, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * API endpoint to get all contacts
 */
app.get("/api/contacts", (req, res) => {
  try {
    const contactsList = Array.from(contacts.values()).sort((a, b) => {
      // Sort by most recent activity (call or message)
      const aTime = a.lastCallTime || a.lastMessageTime || "";
      const bTime = b.lastCallTime || b.lastMessageTime || "";
      return bTime.localeCompare(aTime);
    });

    res.json({ success: true, contacts: contactsList });
  } catch (error) {
    console.error("Error fetching contacts:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to get chat history for a contact
 */
app.get("/api/chat/:phoneNumber", (req, res) => {
  try {
    const phoneNumber = req.params.phoneNumber;
    const history = conversationHistory.get(phoneNumber) || [];

    // Clear unread count when chat is viewed
    if (contacts.has(phoneNumber)) {
      const contactData = contacts.get(phoneNumber);
      contactData.unreadCount = 0;
      contacts.set(phoneNumber, contactData);
    }

    res.json({ success: true, messages: history });
  } catch (error) {
    console.error("Error fetching chat history:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to mark messages as read (clear unread count)
 */
app.post("/api/chat/:phoneNumber/read", (req, res) => {
  try {
    const phoneNumber = req.params.phoneNumber;

    if (contacts.has(phoneNumber)) {
      const contactData = contacts.get(phoneNumber);
      contactData.unreadCount = 0;
      contacts.set(phoneNumber, contactData);
    }

    res.json({ success: true });
  } catch (error) {
    console.error("Error marking messages as read:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to get call logs for a contact
 */
app.get("/api/calls/:phoneNumber", (req, res) => {
  try {
    const phoneNumber = req.params.phoneNumber;
    const calls = Array.from(callLogs.values())
      .filter((call) => call.callerNumber === phoneNumber)
      .sort((a, b) => b.startTime.localeCompare(a.startTime));

    res.json({ success: true, calls });
  } catch (error) {
    console.error("Error fetching call logs:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to get call transcript by call ID
 */
app.get("/api/call/:callId/transcript", (req, res) => {
  try {
    const callId = req.params.callId;
    const callLog = callLogs.get(callId);

    if (!callLog) {
      return res.status(404).json({ success: false, error: "Call not found" });
    }

    res.json({ success: true, call: callLog });
  } catch (error) {
    console.error("Error fetching call transcript:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to get all call logs
 */
app.get("/api/calls", (req, res) => {
  try {
    const calls = Array.from(callLogs.values()).sort((a, b) =>
      b.startTime.localeCompare(a.startTime)
    );

    res.json({ success: true, calls });
  } catch (error) {
    console.error("Error fetching all call logs:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * API endpoint to send a message from web interface
 */
app.post("/api/message/send", async (req, res) => {
  try {
    const { to, message } = req.body;

    if (!to || !message) {
      return res.status(400).json({
        success: false,
        error: "Missing required parameters: 'to' (phone number) and 'message'",
      });
    }

    // Validate phone number format
    const phoneNumber = to.replace(/[^0-9]/g, "");

    // Check if phone number is valid (not "Unknown" or empty)
    if (!phoneNumber || phoneNumber === "" || phoneNumber.length < 10) {
      console.error(
        `❌ Invalid phone number: "${to}" -> "${phoneNumber}" (length: ${phoneNumber.length})`
      );
      return res.status(400).json({
        success: false,
        error: `Invalid phone number format. Received: "${to}". Please ensure the contact has a valid phone number.`,
      });
    }

    // Additional validation: check if it's literally "Unknown"
    if (to.toLowerCase().includes("unknown")) {
      console.error(`❌ Phone number is "Unknown": "${to}"`);
      return res.status(400).json({
        success: false,
        error:
          "Cannot send message: Contact phone number is not available. Please wait for the contact to send a message or make a call first.",
      });
    }

    // Send message via WhatsApp
    const result = await sendWhatsAppMessage(phoneNumber, message);

    if (result.success) {
      // Save message to chat history
      // Messages sent from web interface are from the bot/assistant perspective
      if (!conversationHistory.has(phoneNumber)) {
        conversationHistory.set(phoneNumber, []);
      }
      const history = conversationHistory.get(phoneNumber);
      const messageTimestamp = new Date().toISOString();
      history.push({
        role: "assistant",
        content: message,
        timestamp: messageTimestamp,
      });

      // Keep only last 20 messages
      if (history.length > 20) {
        history.splice(0, history.length - 20);
      }
      conversationHistory.set(phoneNumber, history);

      // Notify frontend of new message
      io.emit("new-message", {
        phoneNumber: phoneNumber,
        message: {
          role: "assistant",
          content: message,
          timestamp: messageTimestamp,
        },
      });

      res.json({
        success: true,
        message: "Message sent successfully",
      });
    } else {
      // Return detailed error message
      const errorMsg =
        result.error || "Failed to send message via WhatsApp API";
      console.error(`❌ Message send failed: ${errorMsg}`);
      res.status(500).json({
        success: false,
        error: errorMsg,
      });
    }
  } catch (error) {
    console.error("Error in /api/message/send:", error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * Diagnostic endpoint to check if dependencies are working
 */
app.get("/api/health/dependencies", async (req, res) => {
  const diagnostics = {
    timestamp: new Date().toISOString(),
    dependencies: {},
    system: {},
  };

  // Check Tesseract.js
  try {
    const { createWorker } = require("tesseract.js");
    const testWorker = await createWorker("eng");
    await testWorker.terminate();
    diagnostics.dependencies.tesseract = {
      status: "ok",
      message: "Tesseract.js is working",
    };
  } catch (error) {
    diagnostics.dependencies.tesseract = {
      status: "error",
      message: error.message,
    };
  }

  // Check pdf-parse
  try {
    const pdfParse = require("pdf-parse");
    diagnostics.dependencies["pdf-parse"] = {
      status: "ok",
      message: "pdf-parse is installed",
    };
  } catch (error) {
    diagnostics.dependencies["pdf-parse"] = {
      status: "error",
      message: error.message,
    };
  }

  // Check pdf-poppler
  try {
    const pdfPoppler = require("pdf-poppler");
    diagnostics.dependencies["pdf-poppler"] = {
      status: "ok",
      message: "pdf-poppler is installed",
    };
  } catch (error) {
    diagnostics.dependencies["pdf-poppler"] = {
      status: "error",
      message: error.message,
    };
  }

  // Check file system permissions
  const fs = require("fs");
  const os = require("os");
  const tempDir = os.tmpdir();
  try {
    fs.accessSync(tempDir, fs.constants.W_OK);
    diagnostics.system.tempDirectory = {
      status: "ok",
      path: tempDir,
      writable: true,
    };
  } catch (error) {
    diagnostics.system.tempDirectory = {
      status: "error",
      path: tempDir,
      writable: false,
      message: error.message,
    };
  }

  // Check poppler binaries (if pdf-poppler is installed)
  if (diagnostics.dependencies["pdf-poppler"]?.status === "ok") {
    const { execSync } = require("child_process");
    try {
      execSync("pdftoppm -h", { stdio: "ignore" });
      diagnostics.system.poppler = {
        status: "ok",
        message: "Poppler binaries are available",
      };
    } catch (error) {
      diagnostics.system.poppler = {
        status: "error",
        message:
          "Poppler binaries not found. Install poppler-utils (Linux) or poppler (Windows/Mac)",
      };
    }
  }

  res.json(diagnostics);
});

// Start the server
const PORT = process.env.PORT || 5005;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server is running at http://0.0.0.0:${PORT}`);
  console.log(
    `📊 Diagnostic endpoint available at: http://0.0.0.0:${PORT}/api/health/dependencies`
  );
});
