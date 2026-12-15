const scripts = new Map<string, Promise<void>>();

/** Share concurrent loads. A failed request must remain retryable. */
export function loadScript(src: string): Promise<void> {
  const existing = scripts.get(src);
  if (existing) return existing;
  const request = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    const failed = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error("Checkout could not load. Check your connection and try again."));
    };
    const timer = setTimeout(failed, 15000);
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = failed;
    document.body.appendChild(script);
  });
  scripts.set(src, request);
  void request.catch(() => scripts.delete(src));
  return request;
}
