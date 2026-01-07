# WhatsApp Webhook Setup Guide

This guide will help you set up webhooks to receive WhatsApp call events.

## Prerequisites

1. ✅ WhatsApp Business API access (Meta Business Manager)
2. ✅ Access Token and Phone Number ID (in your `.env` file)
3. ✅ Your server must be publicly accessible (use ngrok for local development)

## Step 1: Make Your Server Publicly Accessible

For local development, you'll need to expose your local server to the internet using a tunneling service.

### Using Ngrok (Recommended for Development)

1. **Install ngrok**: Download from [ngrok.com](https://ngrok.com/download) or install via package manager

2. **Start your server**:
   ```bash
   node server.js
   ```

3. **Start ngrok tunnel** (in a new terminal):
   ```bash
   ngrok http 19000
   ```

4. **Copy your ngrok URL** (e.g., `https://abc123.ngrok.io`)

### Using Other Tunneling Services

- **Cloudflare Tunnel**: `cloudflared tunnel --url http://localhost:19000`
- **Localtunnel**: `npx localtunnel --port 19000`
- **Serveo**: `ssh -R 80:localhost:19000 serveo.net`

## Step 2: Configure Webhook in Meta Business Manager

1. **Go to Meta Business Manager**
   - Visit [business.facebook.com](https://business.facebook.com)
   - Navigate to your WhatsApp Business Account

2. **Access App Settings**
   - Go to **Settings** → **WhatsApp** → **Configuration**
   - Or go directly to: [developers.facebook.com/apps](https://developers.facebook.com/apps)

3. **Set Up Webhook**
   - Click on **Configure** or **Webhooks** section
   - Click **Edit** or **Add Webhook**

4. **Enter Webhook Details**
   - **Callback URL**: `https://your-ngrok-url.ngrok.io/webhook`
     - ⚠️ **Use `/webhook` (unified endpoint for calls + messages)**
     - Replace `your-ngrok-url.ngrok.io` with your actual ngrok URL
   - **Verify Token**: Enter your `ACCESS_TOKEN` from `.env` (or set `VERIFY_TOKEN` in `.env`)
   - **Subscription Fields**: Subscribe to:
     - ✅ **`call_events`** (required for call functionality)
     - ✅ **`messages`** (required for chat functionality - if using chat feature)

5. **Verify Webhook**
   - Click **Verify and Save**
   - You should see a success message
   - Check your server console - it should log "Webhook verified successfully!"

## Step 3: Subscribe to Call Events

1. **In the Webhook Configuration**:
   - Make sure **"call_events"** is checked in the subscription fields
   - This allows WhatsApp to send call-related webhooks to your server

2. **Verify Subscription**:
   - The webhook should show as "Subscribed" for call_events

## Step 4: Test Your Webhook

1. **Open your web interface**:
   - Navigate to: `http://localhost:19000` (or your ngrok URL)

2. **Make a test call**:
   - Call your WhatsApp Business number from another WhatsApp account
   - You should see:
     - In server console: "Incoming WhatsApp call from..."
     - In browser: Call notification popup

## Troubleshooting

### Webhook Verification Fails

- **Check Verify Token**: Make sure `VERIFY_TOKEN` in `.env` matches what you entered in Meta
- **Check Server is Running**: Ensure your server is running on the correct port
- **Check Ngrok**: Verify ngrok is running and accessible

### Not Receiving Call Events

1. **Check Webhook Subscription**:
   - Go to Meta Business Manager → Webhooks
   - Verify `call_events` is subscribed
   - Check webhook status is "Active"

2. **Check Server Logs**:
   - Look for errors in console
   - Check if webhook POST requests are being received

3. **Verify Permissions**:
   - Ensure your Access Token has `whatsapp_business_management` and `whatsapp_business_messaging` permissions

4. **Test Webhook Manually**:
   - Use Meta's webhook test tool in the dashboard
   - Or use curl:
     ```bash
     curl -X POST https://your-ngrok-url.ngrok.io/call-events \
       -H "Content-Type: application/json" \
       -d '{"entry":[{"changes":[{"value":{"calls":[{"id":"test","event":"connect"}]}}]}]}'
     ```

### Ngrok URL Changes

- **Free ngrok URLs change on restart**: Update webhook URL in Meta Business Manager each time
- **Solution**: Use ngrok paid plan for static domain, or deploy to a production server

## Production Deployment

For production, deploy your server to a cloud platform:

1. **Deploy to Heroku, Railway, Render, or similar**
2. **Update Webhook URL** in Meta Business Manager to your production URL
3. **Ensure HTTPS** is enabled (required for webhooks)
4. **Set environment variables** on your hosting platform

## Environment Variables Reference

Add to your `.env` file:

```env
PORT=19000
ACCESS_TOKEN=your_whatsapp_api_token
PHONE_NUMBER_ID=your_whatsapp_phone_number_id
VERIFY_TOKEN=your_custom_verify_token  # Optional, defaults to ACCESS_TOKEN
```

## Additional Resources

- [WhatsApp Business API Documentation](https://developers.facebook.com/docs/whatsapp/cloud-api)
- [Meta Webhooks Documentation](https://developers.facebook.com/docs/graph-api/webhooks)
- [Ngrok Documentation](https://ngrok.com/docs)

---

**Note**: Keep your ngrok URL updated in Meta Business Manager whenever it changes, or your webhooks will stop working.

