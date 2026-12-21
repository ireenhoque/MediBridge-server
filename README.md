# MediBridge — Backend API

MediBridge Server is the backend API for the MediBridge healthcare and specialist appointment booking platform.

It provides secure authentication, role-based authorization, doctor and patient management, appointment scheduling, payment processing, analytics, and AI-powered health assistance.

The backend follows a modular Express.js architecture and uses MongoDB for data persistence.

## Live API

- **Backend API:** https://medibridge-server-ten.vercel.app
- **Health Check:** https://medibridge-server-ten.vercel.app/api/health
- **Frontend Application:** https://medibridge-client-lime.vercel.app

## Server Repository

https://github.com/ireenhoque/MediBridge-server

## Key Features

### Authentication & Security
- Better Auth authentication.
- Email and password authentication.
- Google OAuth integration.
- Role-based authorization.
- Protected API endpoints.
- Secure session management.
- Admin account seeding.
- Input validation and error handling.

### User & Doctor Management
- Patient and doctor profiles.
- Doctor verification and approval.
- Medical department management.
- Profile image upload through ImageBB.
- Role-based user management.

### Appointment & Scheduling
- Doctor availability management.
- Consultation slot generation.
- Appointment booking and cancellation.
- Double-booking prevention.
- Appointment status management.
- Patient queue management.
- Consultation notes and digital prescriptions.

### Payment Integration
- Stripe Checkout integration.
- Stripe Test Mode support.
- Payment records and transaction tracking.
- Webhook event processing.
- Payment and appointment status synchronization.
- PDF consultation invoices.

### Analytics
- Doctor appointment statistics.
- Revenue analytics.
- Patient feedback statistics.
- Admin platform analytics.
- MongoDB aggregation pipelines.

### AI Health Assistant
- Gemini API integration.
- AI-powered symptom guidance.
- Healthcare department recommendations.
- Relevant specialist suggestions.
- Emergency detection and safety responses.
- Medical disclaimer support.

## Technology Stack

| Category | Technology |
|---|---|
| Runtime | Node.js |
| Framework | Express.js |
| Language | TypeScript |
| Database | MongoDB Atlas |
| ODM | Mongoose |
| Authentication | Better Auth |
| Payment Gateway | Stripe |
| AI Integration | Google Gemini |
| Image Upload | ImageBB |
| PDF Generation | PDFKit |
| Testing | Vitest |
| Deployment | Vercel |

## API Structure

The backend exposes REST API endpoints under `/api`.

Main functional areas include:

| Module | Purpose |
|---|---|
| `/api/auth` | Authentication and sessions |
| `/api/users` | User profiles and profile images |
| `/api/departments` | Medical departments |
| `/api/doctors` | Doctor profiles and specialist search |
| `/api/slots` | Doctor availability and consultation slots |
| `/api/appointments` | Appointment management |
| `/api/payments` | Stripe checkout and payment webhooks |
| `/api/analytics` | Doctor and platform analytics |
| `/api/admin` | Administrative operations |
| `/api/ai` | AI Health Assistant |

## Local Installation

### Prerequisites

- Node.js (LTS recommended)
- npm
- MongoDB Atlas account or local MongoDB instance
- Git

### 1. Clone the repository

```bash
git clone https://github.com/ireenhoque/MediBridge-server.git
```

### 2. Navigate to the project

```bash
cd MediBridge-server
```

### 3. Install dependencies

```bash
npm install
```

### 4. Configure environment variables

Create a `.env` file in the server project root.

Use `.env.example` as the configuration reference.

```env
NODE_ENV=development
PORT=5000

MONGODB_URI=your_mongodb_connection_string

CLIENT_URL=http://localhost:3000

BETTER_AUTH_URL=http://localhost:5000
BETTER_AUTH_SECRET=your_secure_auth_secret

GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret

ADMIN_NAME=Your Admin Name
ADMIN_EMAIL=your_admin_email
ADMIN_PASSWORD=your_admin_password

IMGBB_API_KEY=your_imgbb_api_key

GEMINI_API_KEY=your_gemini_api_key

PAYMENTS_ENABLED=false
STRIPE_SECRET_KEY=your_stripe_test_secret_key
STRIPE_WEBHOOK_SECRET=your_stripe_test_webhook_secret
STRIPE_CURRENCY=bdt
```

**Important:**
- Use a strong, private Better Auth secret.
- Never commit `.env` files.
- Configure real provider credentials before enabling external integrations.
- Keep `PAYMENTS_ENABLED=false` until Stripe Test Mode credentials and webhook configuration are ready.
- Use the appropriate Google OAuth redirect URI for your local or deployed environment.

### 5. Start the development server

```bash
npm run dev
```

The backend should be available at:

http://localhost:5000

### Available Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start development server |
| `npm run build` | Build TypeScript application |
| `npm run typecheck` | Run TypeScript type checking |
| `npm test` | Run Vitest test suite |
| `npm run seed:admin` | Seed the administrator account |

## Demo Credentials

The following dedicated demonstration accounts can be used to test role-based functionality:

| Role | Email | Password |
|---|---|---|
| Admin | YOUR_ADMIN_DEMO_EMAIL | YOUR_ADMIN_DEMO_PASSWORD |
| Doctor | YOUR_DOCTOR_DEMO_EMAIL | YOUR_DOCTOR_DEMO_PASSWORD |
| Patient | YOUR_PATIENT_DEMO_EMAIL | YOUR_PATIENT_DEMO_PASSWORD |

Replace these placeholders with working demo credentials before submission.

## Testing

The project uses Vitest for automated testing.

Run the complete test suite:

```bash
npm test
```

Run TypeScript checks:

```bash
npm run typecheck
```

Build the backend:

```bash
npm run build
```

## Deployment

The backend is deployed on Vercel.

**Production API:**  
https://medibridge-server-ten.vercel.app

**Health Check:**  
https://medibridge-server-ten.vercel.app/api/health

## Related Repository

**Frontend Repository:**  
https://github.com/ireenhoque/MediBridge-client

## Project Purpose

MediBridge Server was developed as part of a full-stack healthcare management project. It demonstrates modular backend architecture, secure authentication, REST API development, MongoDB database operations, payment gateway integration, automated testing, and AI service integration.

## License

This project was developed for educational and academic purposes.
