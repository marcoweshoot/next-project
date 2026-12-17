import { createClient } from '@supabase/supabase-js'

/**
 * Client con service role: ignora le RLS. Solo lato server, e solo dopo aver
 * stabilito chi sta chiamando e cosa può vedere.
 */
export const createAdminSupabase = () =>
  createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
