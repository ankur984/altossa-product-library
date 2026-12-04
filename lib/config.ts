export function collectGroqKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const numberedKeys = Object.entries(env)
    .map(([name, value]) => {
      const match = /^GROQ_API_KEY_(\d+)$/.exec(name);
      const index = match ? Number(match[1]) : 0;
      return { index, value: value?.trim() };
    })
    .filter((entry) => Number.isSafeInteger(entry.index) && entry.index > 0 && entry.value)
    .sort((a, b) => a.index - b.index);
  return [...new Set(numberedKeys.map(({ value }) => value!))];
}

export const config = {
  groq: {
    keys: collectGroqKeys(),
    textModel: process.env.GROQ_TEXT_MODEL || "openai/gpt-oss-120b",
    visionModel: process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b",
  },
  tavily: {
    apiKey: process.env.TAVILY_API_KEY || "",
  },
  supabase: {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
    anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
  },
  storage: {
    bucket: "product-images",
  },
};

export function assertServerConfig() {
  const missing: string[] = [];
  if (config.groq.keys.length === 0) missing.push("GROQ_API_KEY_<number>");
  if (!config.supabase.url) missing.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!config.supabase.serviceRoleKey) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (missing.length) {
    throw new Error(`Missing required server configuration: ${missing.join(", ")}`);
  }
}
