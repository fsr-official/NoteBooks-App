/**
 * Backend configuration shared by the main-process modules.
 *
 * The Backend URL is public (it is the same value the web client ships to
 * every browser), so the production default is baked into the app instead of
 * requiring every install to set an environment variable.
 * NOTEBOOKS_BACKEND_API_BASE_URL still overrides it (development, testing).
 */

export const BACKEND_API_BASE_URL = "https://notebooks-backend.vercel.app/api/v1/";

export function getBackendApiBaseUrl(): string {
  const override = process.env.NOTEBOOKS_BACKEND_API_BASE_URL;
  return override && override.trim() ? override : BACKEND_API_BASE_URL;
}
