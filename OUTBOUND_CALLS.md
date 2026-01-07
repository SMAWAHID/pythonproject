# WhatsApp Outbound Calling Guide

This guide explains how to make outbound calls from your WhatsApp Business account to customers.

## Features

- 📞 **Make Outbound Calls**: Initiate calls to any WhatsApp number
- 🤖 **AI-Powered**: AI handles the conversation automatically
- 💊 **Pharmaceutical Industry**: Same pharmaceutical system prompt as incoming calls
- ⚡ **Real-time**: Low latency voice communication

## Making an Outbound Call

### Method 1: Using API Endpoint (Recommended)

**Endpoint:** `POST /api/call/make`

**Request Body:**
```json
{
  "to": "923172547900",
  "callerName": "Optional: Customer Name"
}
```

**Example using cURL:**
```bash
curl -X POST http://localhost:19000/api/call/make \
  -H "Content-Type: application/json" \
  -d '{
    "to": "923172547900",
    "callerName": "John Doe"
  }'
```

**Example using JavaScript/Node.js:**
```javascript
const axios = require('axios');

async function makeCall() {
  try {
    const response = await axios.post('http://localhost:19000/api/call/make', {
      to: '923172547900',
      callerName: 'John Doe'
    });
    
    console.log('Call initiated:', response.data);
    // Response: { success: true, call_id: "...", message: "..." }
  } catch (error) {
    console.error('Error:', error.response.data);
  }
}

makeCall();
```

**Example using Python:**
```python
import requests

response = requests.post('http://localhost:19000/api/call/make', json={
    'to': '923172547900',
    'callerName': 'John Doe'
})

print(response.json())
```

### Method 2: Direct Function Call (from code)

```javascript
const { makeOutboundCall } = require('./server');

async function callCustomer() {
  const result = await makeOutboundCall('923172547900', {
    callerName: 'John Doe'
  });
  
  if (result.success) {
    console.log('Call ID:', result.call_id);
  } else {
    console.error('Error:', result.error);
  }
}
```

## Phone Number Format

- **Format**: E.164 without the `+` sign
- **Examples**:
  - ✅ `923172547900` (Pakistan)
  - ✅ `14155551234` (US)
  - ✅ `442071234567` (UK)
- **Don't include**: `+`, spaces, dashes, or parentheses

## Call Flow

1. **You initiate call** → `POST /api/call/make`
2. **Server creates WebRTC offer** → Sends to WhatsApp API
3. **WhatsApp notifies recipient** → Phone rings
4. **Recipient answers** → Webhook received at `/webhook`
5. **AI connects automatically** → Starts conversation
6. **Call continues** → AI handles conversation
7. **Either party ends** → Call terminates

## Response Format

### Success Response:
```json
{
  "success": true,
  "call_id": "wacid.HBgPMjMyNjYyODI0MzkwNjkw...",
  "message": "Call initiated to 923172547900. Waiting for answer..."
}
```

### Error Response:
```json
{
  "success": false,
  "error": "Error message here"
}
```

## Server Logs

When you make a call, you'll see:
```
📞 Initiating outbound call to 923172547900...
✅ Outbound call initiated! Call ID: wacid...
📞 Waiting for 923172547900 to answer...
```

When recipient answers:
```
📞 Outbound call connected to John Doe (923172547900)
🤖 AI connecting to outbound call...
✅ OpenAI session ready
🎙️ Starting OpenAI response...
💬 AI: Hello, John Doe! How can I help you today?
```

## Important Notes

### 1. Recipient Must Have WhatsApp
- The recipient must have WhatsApp installed
- Their number must be registered with WhatsApp
- They must have an active internet connection

### 2. Consent and Compliance
- **Always obtain consent** before calling customers
- Comply with local calling regulations
- For pharmaceutical industry: Ensure you have proper consent for medical communications

### 3. Rate Limits
- WhatsApp may have rate limits on outbound calls
- Monitor your API usage
- Don't spam calls to avoid restrictions

### 4. Call Status
- Call may be rejected, unanswered, or busy
- Check server logs for call status
- Handle failures gracefully

## Testing

### Test with Your Own Number:
```bash
# Replace with your WhatsApp number
curl -X POST http://localhost:19000/api/call/make \
  -H "Content-Type: application/json" \
  -d '{"to": "YOUR_WHATSAPP_NUMBER"}'
```

### Expected Behavior:
1. Your phone rings (WhatsApp call)
2. Answer the call
3. AI greets you automatically
4. You can have a conversation with the AI

## Troubleshooting

### Call Not Initiating
- **Check phone number format**: Must be E.164 without `+`
- **Verify API credentials**: Ensure `ACCESS_TOKEN` and `PHONE_NUMBER_ID` are correct
- **Check server logs**: Look for error messages

### Call Initiates but No Answer
- **Recipient not available**: They may not answer
- **WhatsApp not installed**: Recipient must have WhatsApp
- **Network issues**: Check recipient's internet connection

### AI Not Connecting
- **Check OpenAI API key**: Ensure `OPENAI_API_KEY` is set
- **Verify webhook**: Webhook must be configured for call events
- **Check logs**: Look for OpenAI connection errors

## Use Cases

### Pharmaceutical Industry:
- **Follow-up calls**: Call patients for medication reminders
- **Appointment scheduling**: Confirm appointments via voice
- **Customer support**: Provide personalized assistance
- **Product information**: Explain medications and dosages

### Example Workflow:
```javascript
// Automated follow-up call
async function followUpCall(patientNumber, patientName) {
  const result = await makeOutboundCall(patientNumber, {
    callerName: patientName
  });
  
  if (result.success) {
    console.log(`Follow-up call initiated to ${patientName}`);
    // AI will automatically handle the conversation
    // with pharmaceutical industry expertise
  }
}

// Call multiple patients
const patients = [
  { number: '923172547900', name: 'Ali Murad' },
  { number: '923142218998', name: 'Saram' }
];

patients.forEach(patient => {
  setTimeout(() => {
    followUpCall(patient.number, patient.name);
  }, 5000); // 5 second delay between calls
});
```

## Best Practices

1. **Obtain Consent**: Always get permission before calling
2. **Timing**: Call during appropriate hours
3. **Personalization**: Include customer name when available
4. **Error Handling**: Handle failures gracefully
5. **Logging**: Monitor call success rates
6. **Compliance**: Follow pharmaceutical industry regulations

## Security

- **Never expose API endpoints** publicly without authentication
- **Validate phone numbers** before making calls
- **Rate limiting**: Implement rate limiting to prevent abuse
- **Monitoring**: Monitor for suspicious activity

---

**Your WhatsApp Business account can now make AI-powered outbound calls!** 📞🤖

