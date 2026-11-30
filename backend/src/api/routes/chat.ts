import { ChatRequestSchema, ChatResponseSchema } from "@rag/shared";
import { Router } from "express";
import { queryDocuments } from "../../rag/index.js";
import { sendApiError } from "../middleware/error.js";

export const chatRouter = Router();

chatRouter.post("/", async (req, res) => {
  const parsed = ChatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendApiError(res, 400, "Invalid chat request", parsed.error.flatten());
    return;
  }

  const result = await queryDocuments(parsed.data);
  const validated = ChatResponseSchema.parse(result);
  res.status(200).json(validated);
});
