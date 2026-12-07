# TicketPlus Booking Service

**[Open the live TicketPlus app ↗](https://ticketplus-serverless-ops-fh7d.vercel.app/)**

### The source of truth behind every seat

This service owns the business rules that connect events, seat holds, bookings, split rooms, ticket state and check-in. Payment-provider calls live in serverless ops; verified payment outcomes are settled against booking records here.

```mermaid
flowchart LR
    G[Gateway / trusted services] --> B[Booking API]
    B --> A[Authentication and events]
    B --> H[Atomic holds and bookings]
    B --> S[Split rooms and payment state]
    B --> T[Tickets and QR check-in]
    H & S & T --> M[(MongoDB replica set)]
    H & S --> R[(Redis)]
    R --> L[Realtime service]
```

| Problem | Approach |
| --- | --- |
| Competing seat requests | Atomic hold and booking rules, with concurrency tests. |
| Group checkout | Split rooms coordinate contributions and expiry; whole-rupee math is shared. |
| Payment integrity | Trusted payment order records and settlement follow provider verification by serverless ops. |
| Live seat maps | Redis-backed signals feed the realtime layer. |
| Entry | QR check-in is implemented; the full camera journey requires real-device verification. |

MongoDB transactions require a replica set. Redis is required: a rolling 60-second window activates a 1.15 multiplier after 50 successful holds, and a user is limited to four distinct rows per event in that window. The Redis integration test runs with `TEST_REDIS_URL`; CI provides Redis.

## Run and configure

Copy configuration from `.env.example`, including `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `QR_TOKEN_SECRET`, `INTERNAL_SERVICE_TOKEN` and `CORS_ORIGINS`. Keep secrets private and use distinct JWT and QR secrets.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Use Node 22 and the pinned pnpm version. Deployed cancellation/refund journeys and real payment-provider behavior still need completion or verification; automated tests are not proof of provider settlement.

---
[TicketPlus architecture & repositories](https://github.com/jagankumarpatra/TicketPlus) · [Master specification (PDF)](https://github.com/jagankumarpatra/TicketPlus/blob/main/docs/TicketPlus_Project1_Master_Specification_v4.pdf) · [Deployment guide](https://github.com/jagankumarpatra/ticketplus-web/blob/main/docs/deployment.md)
