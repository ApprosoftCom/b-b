import cookieParser from "cookie-parser";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import path from "path";

import { accountRoutes } from "./routes/accounts/accountRoutes";
import { adminRoutes } from "./routes/admin/adminRoutes";
import { authRoutes } from "./routes/auth/authRoutes";
import { consentRoutes } from "./routes/consent/consentRoutes";
import { documentsRoutes } from "./routes/documents/documentsRoutes";
import { fundsRoutes } from "./routes/funds/fundsRoutes";
import { investorRoutes } from "./routes/investors/investorRoutes";
import { statementsRoutes } from "./routes/statements/statementsRoutes";
import { supportRoutes } from "./routes/support/supportRoutes";
import { transactionRoutes } from "./routes/transactions/transactionRoutes";

import { sessionActivityMiddleware } from "./middleware/sessionActivityMiddleware";

// Always load backend/.env regardless of process cwd (nodemon / IDE launchers).
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const app = express();
const port = Number(process.env.PORT) || 5000;
const frontendOrigin = process.env.FRONTEND_URL || "http://localhost:3000";
app.set('trust proxy', 1);

app.use(
  cors({
    origin: frontendOrigin,
    credentials: true,
  })
);
app.use(cookieParser());
// Generated statement PDFs are posted as base64, so this path needs a larger body than the default.
app.use("/api/statements", express.json({ limit: "20mb" }));
app.use(express.json());
app.use(sessionActivityMiddleware);
app.use("/uploads", express.static(path.resolve(process.cwd(), "public", "uploads")));

app.use(adminRoutes);
app.use(authRoutes);
app.use(consentRoutes);
app.use(investorRoutes);
app.use(accountRoutes);
app.use(transactionRoutes);
app.use(fundsRoutes);
app.use(documentsRoutes);
app.use(statementsRoutes);
app.use(supportRoutes);

app.listen(port, () => {
  console.log(`API server running on http://localhost:${port}`);
});
