-- Disposable Compose database only
insert into auth.users(id,email,email_confirmed_at)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','load@test.invalid',now()) on conflict do nothing;
insert into public.notices(id,owner_id,title,area_label,category,expires_at)
select ('aaaaaaaa-aaaa-4aaa-8aaa-' || lpad(i::text,12,'0'))::uuid,
 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Local event ' || i, 'Central', 'Events', now() + interval '1 day'
from generate_series(1,1000) i on conflict (id) do update set expires_at = excluded.expires_at;
