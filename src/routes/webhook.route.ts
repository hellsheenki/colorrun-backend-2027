import { Router } from "express";
import { handleMidtransWebhook } from "../controllers/webhook.controller"; 

const router = Router();

// Endpoint ini akan menjadi: /api/v1/webhook/notification
router.post("/notification", handleMidtransWebhook);

export default router;