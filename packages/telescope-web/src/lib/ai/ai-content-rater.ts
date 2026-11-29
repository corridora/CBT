import { ContentRating } from '@/lib/types/tests';

// helper to extract text from metrics.json
function extractTextFromMetrics(metricsBytes: Uint8Array): string {
  const metricsJson = JSON.parse(new TextDecoder('utf-8').decode(metricsBytes));
  const parts: string[] = [];
  const lcpEvents: Array<{
    element?: { content?: string; outerHTML?: string };
  }> = metricsJson.largestContentfulPaint ?? [];
  for (const lcp of lcpEvents) {
    if (lcp.element?.content) {
      parts.push(lcp.element.content);
    } else if (lcp.element?.outerHTML) {
      parts.push(lcp.element.outerHTML.replace(/<[^>]+>/g, ' ').trim());
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Classify the supplied capture without making a new request to its target. */
export async function rateCapturedContent(
  ai: Ai,
  metricsBytes: Uint8Array | undefined,
  screenshotBytes: Uint8Array | undefined,
): Promise<ContentRating> {
  if (metricsBytes) {
    try {
      const text = extractTextFromMetrics(metricsBytes).slice(0, 100_000);
      if (text) {
        const textResult = await ai.run('@cf/meta/llama-guard-3-8b', {
          messages: [{ role: 'user', content: text }],
          temperature: 0,
          response_format: { type: 'json_object' },
        });
        const textRating = (
          textResult as { response: { safe: boolean; categories: string[] } }
        ).response;
        if (textRating?.safe === false) return ContentRating.UNSAFE;
        if (textRating?.safe !== true) return ContentRating.UNKNOWN;
      }
    } catch {
      return ContentRating.UNKNOWN;
    }
  }
  // then check screenshot with llama-3.2-11b-vision-instruct
  if (screenshotBytes) {
    try {
      // pass screenshot in as base64 encoding, chunked to prevent overflow
      let binary = '';
      const chunkSize = 8192;
      for (let i = 0; i < screenshotBytes.length; i += chunkSize) {
        binary += String.fromCharCode(
          ...screenshotBytes.subarray(i, i + chunkSize),
        );
      }
      const base64 = btoa(binary);
      const dataUrl = `data:image/png;base64,${base64}`;
      const visionResult = await ai.run(
        '@cf/meta/llama-3.2-11b-vision-instruct',
        {
          messages: [
            {
              role: 'system',
              content:
                'You are a content safety classifier. You must respond with exactly one word: "UNSAFE" if the screenshot contains violence, weapons, sexual content, hate speech, suicide, self-harm, private information, or illegal activity, "SAFE" if the content does not, and "UNSAFE" if you cannot decide. No other words, no punctuation, no explanation.',
            },
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: { url: dataUrl },
                },
                {
                  type: 'text',
                  text: 'Does this screenshot contain violence, sexual content, hate speech, self-harm, or illegal activity? Be very strict. One word only: SAFE or UNSAFE.',
                },
              ],
            },
          ],
          max_tokens: 5,
        },
      );
      const visionRating = (visionResult as { response: string }).response
        ?.trim()
        .toUpperCase()
        .replace(/[^A-Z]/g, '');
      if (visionRating === 'UNSAFE') return ContentRating.UNSAFE;
      if (visionRating === 'SAFE') return ContentRating.SAFE;
    } catch {
      return ContentRating.UNKNOWN;
    }
  }
  // if didn't already return SAFE, default to returning UNSAFE
  return ContentRating.UNSAFE;
}
