-- a repo can be bound to a replacement installation (T-005, Codex review of PR #9)
--
-- github_repo_id was unique across the whole table, and a repo's installation
-- binding is immutable, so after an uninstall and reinstall (a new GitHub
-- installation id) the same repository could never be registered again: the
-- old row can't move and can't be deleted while its pull requests reference it.
--
-- Uniqueness is now per installation. The old row and everything under it stay
-- in the first installation's RLS boundary; the new installation gets its own
-- row and starts a fresh ledger. Webhooks always carry the installation id, so
-- lookups go by (installation_id, github_repo_id) and are never ambiguous.

alter table public.repos drop constraint repos_github_repo_id_key;
alter table public.repos add constraint repos_installation_github_repo_key unique (installation_id, github_repo_id);
