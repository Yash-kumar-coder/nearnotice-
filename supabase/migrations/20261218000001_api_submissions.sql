-- Apply after switching clients. Only the backend DB role may submit.
revoke insert on public.notice_reports, public.support_tickets from public, anon, authenticated;
revoke execute on function public.increment_notice_views(uuid) from public, anon, authenticated;
