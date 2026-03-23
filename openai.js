import OpenAI from "openai";
import dotenv from "dotenv";

dotenv.config();

const BASE_URL = "https://space.ai-builders.com/backend/v1";

/**
 * OpenAI 兼容客户端，用于调用 AI Builder Space（Bearer：AI_BUILDER_TOKEN）。
 * 文档：https://space.ai-builders.com/backend/openapi.json
 */
export function createAIClient() {
  const token = process.env.AI_BUILDER_TOKEN;
  if (!token) {
    throw new Error("缺少环境变量 AI_BUILDER_TOKEN");
  }
  return new OpenAI({
    baseURL: BASE_URL,
    apiKey: token,
  });
}

export { BASE_URL };
