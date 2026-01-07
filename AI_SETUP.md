# OpenAI Realtime API Integration Guide

This guide explains how to set up the AI auto-answer system using OpenAI's Realtime API for WhatsApp calls.

## Features

- 🤖 **Automatic AI Answering**: Calls are automatically answered by an AI assistant
- 🎙️ **Real-time Voice Communication**: Natural, real-time voice conversations (not STT/TTS)
- 💬 **Conversational AI**: Powered by OpenAI's Realtime API for low-latency voice interactions
- 📞 **No Browser Required**: Fully automatic - no human intervention needed

## Prerequisites

1. ✅ WhatsApp Business API access (already configured)
2. ✅ OpenAI API key with access to Realtime API
3. ✅ Node.js server running

## Setup Instructions

### 1. Get OpenAI API Key

1. Go to [platform.openai.com](https://platform.openai.com)
2. Navigate to **API Keys** section
3. Create a new API key or use an existing one
4. **Important**: Ensure your API key has access to the Realtime API (check your OpenAI plan)

### 2. Configure Environment Variables

Add the following to your `.env` file:

```env
# OpenAI Configuration
OPENAI_API_KEY=sk-your-openai-api-key-here

# Optional: Customize AI behavior
OPENAI_VOICE=alloy                    # Options: alloy, echo, fable, onyx, nova, shimmer
OPENAI_TEMPERATURE=0.8                # 0.0 - 1.0 (lower = more focused, higher = more creative)
AI_AUTO_ANSWER=true                   # Set to "false" to disable auto-answer

# Optional: Custom AI instructions
OPENAI_INSTRUCTIONS=You are a helpful AI assistant answering phone calls. Be friendly, concise, and professional.
```

### 3. Voice Options

Available voices from OpenAI:
- `alloy` - Balanced, neutral voice
- `echo` - Clear, professional voice
- `fable` - Warm, friendly voice
- `onyx` - Deep, authoritative voice
- `nova` - Energetic, vibrant voice
- `shimmer` - Soft, calm voice

### 4. Start the Server

```bash
node server.js
```

The server will automatically:
- ✅ Answer incoming WhatsApp calls
- ✅ Connect to OpenAI Realtime API
- ✅ Start AI conversation with caller
- ✅ Handle real-time audio streaming

## How It Works

### Call Flow

1. **Incoming Call** 📞
   - WhatsApp sends webhook to `/call-events`
   - Server receives call event with SDP offer

2. **Auto-Answer** 🤖
   - Server automatically accepts the call
   - Establishes WebRTC connection with WhatsApp

3. **AI Connection** 🎙️
   - Connects to OpenAI Realtime API via WebSocket
   - Configures AI voice and instructions

4. **Audio Bridging** 🔄
   - WhatsApp audio → OpenAI Realtime API (real-time processing)
   - OpenAI audio → WhatsApp (AI responses)

5. **Conversation** 💬
   - AI handles the entire conversation
   - Natural voice-to-voice interaction
   - Low latency for real-time responses

### Audio Processing

The system handles audio conversion automatically:
- **WebRTC Audio** (from WhatsApp) → **PCM16** (for OpenAI)
- **PCM16 Audio** (from OpenAI) → **WebRTC Audio** (to WhatsApp)

**Note**: Audio format conversion requires proper implementation. The current code includes placeholders for audio processing that need to be completed based on your specific WebRTC setup.

## Configuration Options

### Environment Variables

| Variable | Description | Default | Required |
|----------|-------------|---------|----------|
| `OPENAI_API_KEY` | Your OpenAI API key | - | ✅ Yes |
| `OPENAI_VOICE` | AI voice selection | `alloy` | ❌ No |
| `OPENAI_TEMPERATURE` | AI creativity (0.0-1.0) | `0.8` | ❌ No |
| `OPENAI_INSTRUCTIONS` | Custom AI instructions | Default friendly assistant | ❌ No |
| `AI_AUTO_ANSWER` | Enable/disable auto-answer | `true` | ❌ No |

### Example Custom Instructions

```env
OPENAI_INSTRUCTIONS=You are a customer service representative for a tech company. 
Be professional, empathetic, and solution-oriented. Keep responses under 30 seconds.
Always ask how you can help first.
```

## Monitoring

The server logs important events:

- 🤖 `AI Auto-Answer enabled - Answering call with AI...`
- ✅ `OpenAI session ready`
- 📞 `Audio track received from WhatsApp`
- 🎤 `User started speaking`
- 💬 `AI Transcript: [transcription]`
- 🔊 `Sending [X] bytes of AI audio to WhatsApp`

## Troubleshooting

### Calls Not Being Answered

1. **Check OpenAI API Key**:
   ```bash
   # Verify in .env
   echo $OPENAI_API_KEY
   ```

2. **Check AI Auto-Answer Setting**:
   ```bash
   # Should be "true" or not set (defaults to true)
   AI_AUTO_ANSWER=true
   ```

3. **Verify Webhook Setup**:
   - Ensure webhooks are configured in Meta Business Manager
   - Check server logs for webhook events

### Audio Issues

1. **No Audio from AI**:
   - Check OpenAI API connection in logs
   - Verify audio format conversion is working
   - Check WebRTC connection status

2. **Audio Quality Issues**:
   - Check internet connection (affects WebRTC)
   - Verify STUN server is accessible
   - Consider audio bitrate settings

### OpenAI API Errors

1. **Authentication Failed**:
   - Verify API key is correct
   - Check API key permissions
   - Ensure Realtime API access is enabled

2. **Rate Limits**:
   - Check OpenAI usage dashboard
   - Consider upgrading plan if needed
   - Implement rate limiting if necessary

## Disabling AI Auto-Answer

To disable AI auto-answer and return to browser-based answering:

```env
AI_AUTO_ANSWER=false
```

When disabled, calls will wait for browser interaction (original behavior).

## Advanced Configuration

### Custom System Instructions

Create sophisticated AI personas:

```env
OPENAI_INSTRUCTIONS=You are Dr. Sarah Chen, a medical appointment scheduler. 
You help patients schedule appointments, answer basic health questions, 
and provide clinic information. Always verify patient information before scheduling.
```

### Multiple Voice Profiles

You can create different `.env` files for different use cases:

**`.env.customer-service`**:
```env
OPENAI_VOICE=nova
OPENAI_TEMPERATURE=0.7
OPENAI_INSTRUCTIONS=You are an energetic customer service agent...
```

**`.env.technical-support`**:
```env
OPENAI_VOICE=onyx
OPENAI_TEMPERATURE=0.5
OPENAI_INSTRUCTIONS=You are a technical support specialist...
```

## Next Steps

1. **Test with a Phone Call**: Make a test call to your WhatsApp Business number
2. **Monitor Logs**: Watch server console for AI interactions
3. **Customize Instructions**: Adjust AI behavior for your use case
4. **Fine-tune Voice**: Try different voices to find the best fit

## Support

For issues:
- Check server logs for error messages
- Verify all environment variables are set
- Test OpenAI API key independently
- Review webhook configuration in Meta Business Manager

---

**Note**: This integration uses OpenAI's Realtime API which provides true real-time voice conversation (not separate STT/TTS). The audio processing requires proper WebRTC audio frame handling which may need additional implementation based on your specific setup.

