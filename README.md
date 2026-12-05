# ticketplus-booking-service

Booking-service foundation for TicketPlus. It implements authentication, event and seat APIs, atomic holds, split-room coordination, QR check-in, and Redis-backed realtime demand signals. Payment order creation and verification remain in Phase 4.

Use Node 22 and pnpm 11.25.0. Run `pnpm install`, `pnpm lint`, `pnpm typecheck`, and `pnpm test`. The MongoDB connection requires a replica set for transaction support.

The service requires Redis. A rolling 60-second window activates a 1.15 multiplier after 50 successful holds; a user is limited to four distinct rows per event in that window. The Redis integration test runs when `TEST_REDIS_URL` is set, and CI provides Redis.
