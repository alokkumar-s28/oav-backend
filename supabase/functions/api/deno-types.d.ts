// Ambient TypeScript declarations for Deno / Supabase Edge URL imports
// Ignored by Deno bundler during deployment; resolves IDE TS language server warnings.

declare module "https://deno.land/std@0.168.0/http/server.ts" {
  export function serve(handler: (req: Request) => Response | Promise<Response>): void;
}

declare module "https://esm.sh/@supabase/supabase-js@2.39.8" {
  export function createClient(supabaseUrl: string, supabaseKey: string, options?: Record<string, unknown>): any;
}
