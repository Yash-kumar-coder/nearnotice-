import { apiUrl } from '../lib/publicFeed';
import { supabase } from '../lib/supabase';

export type SupportTicketType =
  | 'contact_support'
  | 'report_notice'
  | 'report_user'
  | 'safety_inquiry'
  | 'general';

export type SupportTicketStatus = 'pending' | 'in_progress' | 'resolved' | 'dismissed';

export interface SupportTicket {
  id: string;
  type: SupportTicketType;
  name: string | null;
  email: string | null;
  phone: string | null;
  subject: string | null;
  message: string;
  target_id: string | null;
  target_type: 'notice' | 'user' | 'other' | null;
  reason: string | null;
  status: SupportTicketStatus;
  user_id: string | null;
  admin_notes: string | null;
  created_at: string;
  updated_at?: string;
}

export interface CreateContactSupportPayload {
  name: string;
  email: string;
  phone?: string;
  subject: string;
  message: string;
}

export interface CreateReportPayload {
  targetType: 'notice' | 'user';
  targetId: string;
  reason: string;
  details: string;
  reporterName?: string;
  reporterEmail?: string;
  reporterPhone?: string;
}

const LOCAL_STORAGE_KEY = 'nearnotice_support_tickets_cache';

function getLocalTickets(): SupportTicket[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

async function submit(path: string, payload: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Please sign in to submit.');
  if (apiUrl) {
    const response = await fetch(apiUrl + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('Submission failed. Please try again later.');
    return response.json();
  }
  const report = path === '/reports';
  const { data, error } = report
    ? await supabase.from('notice_reports').insert({ ...payload, reporter_id: session.user.id })
    : await supabase.from('support_tickets').insert({ ...payload, user_id: session.user.id }).select('id').single();
  if (error) throw new Error('Submission failed. Please try again later.');
  return data;
}

export class SupportService {
  static reportNotice(notice_id: string, reason: string, details: string | null) {
    return submit('/reports', { notice_id, reason, details });
  }

  static async submitContactSupport(payload: CreateContactSupportPayload) {
    const { id } = await submit('/support/tickets', {
      type: 'contact_support', name: payload.name.trim(), email: payload.email.trim(),
      phone: payload.phone?.trim() || undefined, subject: payload.subject.trim(), message: payload.message.trim(),
    });
    return { success: true, id };
  }

  static async submitReport(payload: CreateReportPayload) {
    const { id } = await submit('/support/tickets', {
      type: payload.targetType === 'notice' ? 'report_notice' : 'report_user',
      name: payload.reporterName?.trim() || undefined,
      email: payload.reporterEmail?.trim() || undefined,
      phone: payload.reporterPhone?.trim() || undefined,
      subject: `Report ${payload.targetType}: ${payload.reason}`,
      message: payload.details.trim(), target_id: payload.targetId.trim(),
      target_type: payload.targetType, reason: payload.reason,
    });
    return { success: true, id };
  }

  /**
   * Fetch all tickets for Admin Console
   */
  static async fetchAdminTickets(): Promise<SupportTicket[]> {
    let serverTickets: SupportTicket[] = [];

    try {
      const { data, error } = await supabase
        .from('support_tickets')
        .select('*')
        .order('created_at', { ascending: false });

      if (!error && data) {
        serverTickets = data as SupportTicket[];
      }
    } catch (err) {
      console.warn('[NearNotice] Unable to fetch support_tickets from server:', err);
    }

    // Merge with local cached tickets that might not yet be in DB
    const local = getLocalTickets();
    const serverIds = new Set(serverTickets.map((t) => t.id));
    const merged = [...serverTickets];

    for (const item of local) {
      if (!serverIds.has(item.id)) {
        merged.push(item);
      }
    }

    // Sort by created_at desc
    return merged.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  }

  /**
   * Update status of a ticket in Admin console
   */
  static async updateTicketStatus(
    id: string,
    status: SupportTicketStatus,
    adminNotes?: string
  ): Promise<boolean> {
    try {
      await supabase
        .from('support_tickets')
        .update({
          status,
          admin_notes: adminNotes !== undefined ? adminNotes : undefined,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);
    } catch {
      // Fallback
    }

    // Update local cache
    const list = getLocalTickets();
    const updated = list.map((t) =>
      t.id === id ? { ...t, status, admin_notes: adminNotes ?? t.admin_notes } : t
    );
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(updated));
    } catch {}

    return true;
  }

  /**
   * Delete a ticket in Admin console
   */
  static async deleteTicket(id: string): Promise<boolean> {
    try {
      await supabase.from('support_tickets').delete().eq('id', id);
    } catch {}

    const list = getLocalTickets();
    const updated = list.filter((t) => t.id !== id);
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(updated));
    } catch {}

    return true;
  }
}
