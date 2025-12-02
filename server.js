// server/index.js
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import connectDB from "./config/db.js";

// Routes
import ticketRoutes from "./routes/ticketRoutes.js";
import teamRoutes from "./routes/teamRoutes.js";
import departmentRoutes from "./routes/departmentRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import authRoutes from "./routes/authRoutes.js";

dotenv.config();

const app = express();

// ------------------------
// MIDDLEWARE
// ------------------------
app.use(express.json());

// FIXED CORS (CRITICAL)
app.use(
  cors({
    origin: [
      "http://localhost:5173", // Vite frontend
      "http://localhost:3000", // React default
    ],
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  })
);

// Debugging log
app.use((req, res, next) => {
  console.log(`➡️ ${req.method} ${req.url}`);
  next();
});

// ------------------------
// API ROUTES
// ------------------------
app.use("/api/tickets", ticketRoutes);
app.use("/api/team-members", teamRoutes);
app.use("/api/departments", departmentRoutes);
app.use("/api/users", userRoutes);
app.use("/api/auth", authRoutes); // OTP, Login, Register

// ------------------------
// START SERVER ONLY AFTER DB CONNECTS
// ------------------------
const startServer = async () => {
  try {
    await connectDB();
    console.log("✅ MongoDB Connected Successfully");

    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () =>
      console.log(`🚀 Server running at http://localhost:${PORT}`)
    );
  } catch (error) {
    console.error("❌ Server startup error:", error.message);
    process.exit(1);
  }
};

startServer();
