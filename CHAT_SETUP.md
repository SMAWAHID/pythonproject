# WhatsApp Chat Setup Guide

This guide explains how to set up WhatsApp chat functionality with AI responses for the pharmaceutical industry.

## Features

- 📨 **Automatic Message Handling**: AI responds to incoming WhatsApp text messages
- 💊 **Pharmaceutical Industry Focus**: Specialized system prompt for pharmaceutical customer service
- 🤖 **OpenAI Powered**: Uses GPT-4o for intelligent, context-aware responses
- ⚡ **Real-time Responses**: Instant AI replies to customer inquiries

## Prerequisites

1. ✅ WhatsApp Business API access (already configured for calls)
2. ✅ OpenAI API key (same one used for calls)
3. ✅ Server running with message webhook configured

## Setup Instructions

### 1. Configure Unified Webhook in Meta Business Manager

**Important**: Meta Business Manager only allows ONE webhook URL. This single webhook handles both calls AND messages!

1. **Go to Meta Business Manager**
   - Visit [business.facebook.com](https://business.facebook.com)
   - Navigate to your WhatsApp Business Account

2. **Set Up Unified Webhook**
   - Go to **Settings** → **WhatsApp** → **Configuration**
   - Under **Webhooks**, click **Configure** or **Edit**

3. **Enter Webhook Details**
   - **Callback URL**: `https://your-ngrok-url.ngrok.io/webhook`
     - ⚠️ **Use `/webhook` (not `/call-events` or `/message-events`)**
     - Replace `your-ngrok-url.ngrok.io` with your actual ngrok URL (or production URL)
   - **Verify Token**: Enter your `ACCESS_TOKEN` from `.env` (or set `VERIFY_TOKEN` in `.env`)
   - **Subscription Fields**: Subscribe to BOTH:
     - ✅ **`messages`** (required for chat functionality)
     - ✅ **`call_events`** (required for call functionality)

4. **Verify Webhook**
   - Click **Verify and Save**
   - You should see "✅ Webhook verified successfully! (Calls + Messages)" in your server console

**Note**: If you already have a webhook configured for calls, just update the URL to `/webhook` and make sure both `messages` and `call_events` are subscribed!

### 2. Environment Variables (Optional)

Add these to your `.env` file to customize chat behavior:

```env
# OpenAI Chat Configuration (optional)
OPENAI_CHAT_MODEL=gpt-4o                    # Model for text responses (default: gpt-4o)
OPENAI_CHAT_TEMPERATURE=0.7                 # Response creativity (0.0-1.0, default: 0.7)
OPENAI_CHAT_MAX_TOKENS=500                  # Max response length (default: 500)

# Custom Pharmaceutical System Prompt (optional)
# If not set, uses the default pharmaceutical industry prompt
PHARMACEUTICAL_SYSTEM_PROMPT=Your custom prompt here...
```

### 3. Test the Chat

1. **Send a test message** to your WhatsApp Business number
2. **Check server logs** - you should see:
   ```
   📨 Incoming message from [Name] ([Number]): [Message]
   🤖 AI Response: [Response]
   ✅ Message sent successfully to [Number]
   ```

## How It Works

### Message Flow

1. **User sends message** → WhatsApp receives text message
2. **Webhook triggered** → Server receives message at `/message-events`
3. **AI processes** → OpenAI Chat API generates pharmaceutical-appropriate response
4. **Response sent** → AI reply sent back to user via WhatsApp API

### Pharmaceutical System Prompt

The AI is configured with a specialized pharmaceutical industry system prompt that:

- ✅ Provides accurate product information
- ✅ Ensures regulatory compliance
- ✅ Includes medical disclaimers
- ✅ Maintains professional communication
- ✅ Prioritizes patient safety
- ✅ Directs medical questions to licensed professionals

**Key Features:**
- Never provides medical diagnoses
- Always recommends consulting healthcare providers
- Uses professional pharmaceutical terminology
- Compliant with industry standards

## Customization

### Change System Prompt

You can customize the pharmaceutical prompt by setting `PHARMACEUTICAL_SYSTEM_PROMPT` in your `.env` file:

```env
PHARMACEUTICAL_SYSTEM_PROMPT=You are a customer service representative for [Your Company Name]. 
Your role is to assist customers with product inquiries, order information, and general support.
Always maintain a professional and helpful tone.
```

### Adjust Response Style

Modify these in `.env`:

```env
# More creative responses
OPENAI_CHAT_TEMPERATURE=0.9

# Longer responses
OPENAI_CHAT_MAX_TOKENS=1000

# Use different model
OPENAI_CHAT_MODEL=gpt-4o-mini  # Faster, cheaper
```

## Troubleshooting

### Messages Not Being Received

1. **Check Webhook Configuration**:
   - Verify webhook URL is correct in Meta Business Manager
   - Ensure `messages` is subscribed in webhook settings
   - Check webhook status shows "Active"

2. **Check Server Logs**:
   - Look for "📨 Incoming message" logs
   - Check for webhook errors

3. **Verify Permissions**:
   - Ensure your Access Token has `whatsapp_business_messaging` permission

### AI Not Responding

1. **Check OpenAI API Key**:
   ```bash
   echo $OPENAI_API_KEY
   ```

2. **Check Server Logs**:
   - Look for "❌ Error generating AI response" messages
   - Verify OpenAI API is accessible

3. **Test OpenAI Connection**:
   - The same API key used for calls should work for chat

### Message Send Failures

1. **Check WhatsApp API Response**:
   - Look for error details in server logs
   - Verify `PHONE_NUMBER_ID` is correct

2. **Verify Access Token**:
   - Ensure token has message sending permissions
   - Check token hasn't expired

## Example Conversation

**User:** "Hi, I have a question about your medication"

**AI:** "Hello! I'd be happy to help you with information about our medications. Could you please let me know which specific medication you're asking about? 

Please note that for detailed medical information, dosage instructions, or treatment recommendations, I recommend consulting with your licensed healthcare provider. I can provide general product information and answer questions about our pharmaceutical products.

How can I assist you today?"

## Production Deployment

For production:

1. **Use a production URL** instead of ngrok
2. **Set up proper error handling** and logging
3. **Monitor API usage** and costs
4. **Implement rate limiting** if needed
5. **Add conversation history** for context (future enhancement)

## Next Steps

- ✅ Chat functionality is now active
- ✅ Pharmaceutical system prompt configured
- ✅ Ready to handle customer inquiries

**Your WhatsApp Business number now supports both:**
- 📞 **Voice Calls** (with AI auto-answer)
- 📨 **Text Messages** (with AI responses)

---

**Note**: Make sure to configure the message webhook in Meta Business Manager for chat functionality to work!

