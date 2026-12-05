import cors from "cors";
import express from "express";

export const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: (process.env.CORS_ORIGINS ?? "").split(",").filter(Boolean) }));
app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true, serverNow: new Date().toISOString() }));
app.use((error: { status?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error" });
});
