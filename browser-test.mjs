// UI tests can reuse an existing Playwright installation, including the .NET bundle.
export async function launchBrowser() {
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  return chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined});
}
