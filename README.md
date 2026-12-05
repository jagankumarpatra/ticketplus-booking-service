# ticketplus-booking-service

Booking-service foundation for TicketPlus. The current code is an early scaffold; authentication, event APIs, booking endpoints, and concurrency integration tests are still to be implemented.

Use Node 22 and pnpm 11.25.0. Run `pnpm install`, `pnpm lint`, `pnpm typecheck`, and `pnpm test`. The MongoDB connection requires a replica set for transaction support.
