# Pal AI

A customizable AI chatbot that learns about you through conversation.

- Login with Google or email (Firebase Auth)
- Streaming chat powered by Groq
- Teach Pal through chat ("remember that...") - saved per user in Firestore
- Personas, tone and instructions you control
- Attach files (PDF/text/code) in chat and read them
- Hands-free voice chat (Groq Whisper + browser speech)
- Projects with their own instructions and files

## Run locally
```
cp .env.example .env   # fill in GROQ_API_KEY and the Firebase web config
npm install
npm start              # http://localhost:3000
```
