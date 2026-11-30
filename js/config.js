// Supabase project settings for cloud sync.
// The publishable (anon) key is designed to be public: it only identifies the project.
// Data access is enforced by Row Level Security in supabase/schema.sql, and all
// stored data is encrypted on the device before upload. Never put a service_role /
// secret key here.
// Leave both empty to run FinTrack in device-only mode.
export const SUPABASE_URL = 'https://zfxplidkybwflsfdkmsg.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_-CSUdNqYbpCQxpl7f4SRkw_klUV20C-';
