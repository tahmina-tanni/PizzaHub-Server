# PizzaHub Server

Backend API for PizzaHub (Assignment 9), built with Express.js and TypeScript.

## Tech Stack (Phase 1 scaffold)

- Node.js + TypeScript
- Express.js
- CORS
- dotenv (environment variable loading)

Planned for later phases (not implemented in Phase 1): MongoDB, Better Auth, Google OAuth, JWT role-based authorization, Stripe Checkout (Vendor Premium subscriptions only), ImgBB, and PizzaHub business APIs.

## Prerequisites

- Node.js (v18+ recommended)
- npm

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create a local environment file from the template:
   ```bash
   copy .env.example .env
   ```
   (macOS/Linux: `cp .env.example .env`)
3. Fill in environment values locally. **Do not commit real secrets.**

## Scripts

- `npm run dev` — Start the development server with auto-reload (tsx watch)
- `npm run typecheck` — Run TypeScript type checking (no emit)
- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run the compiled server from `dist/`

## Local Endpoint (scaffold only)

- `GET /health` — Basic health check returning service status.

## Environment Variables

See `.env.example` for the required variable names. No real credentials are included in this repository template.

## Notes

- This is a Phase 1 scaffold only. No business features, authentication, payment, database, or image-upload functionality is implemented yet.
- The Stripe webhook endpoint (when added in a later phase) will require raw-body handling for signature verification.
