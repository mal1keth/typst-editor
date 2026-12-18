import { useState } from "react";
import { api, type User } from "../../lib/api";
import { useAuthStore } from "../../stores/authStore";
import { buttonClasses } from "../ui/Button";
import { PaletteSwitch } from "../ui/PaletteSwitch";
import { ThemeSwitch } from "../ui/ThemeSwitch";

interface Props {
  user: User;
  onClose: () => void;
}

export function AccountSettings({ user, onClose }: Props) {
  const { checkAuth } = useAuthStore();
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSaving(true);
    try {
      await api.auth.setPassword(
        password,
        user.hasPassword ? currentPassword : undefined
      );
      setSuccess("Password updated successfully");
      setPassword("");
      setCurrentPassword("");
      await checkAuth();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="w-full max-w-md rounded-lg border border-hairline bg-surface p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">
            Account Settings
          </h2>
          <button
            onClick={onClose}
            className="text-muted hover:text-ink"
          >
            &times;
          </button>
        </div>

        <div className="mb-6 space-y-2 text-sm">
          <div>
            <span className="text-muted">Name: </span>
            <span className="text-ink">{user.displayName}</span>
          </div>
          <div>
            <span className="text-muted">Email: </span>
            <span className="text-ink">{user.email || "Not set"}</span>
          </div>
          <div>
            <span className="text-muted">GitHub: </span>
            {user.hasGithub ? (
              <span className="text-success">
                {user.githubLogin} (connected)
              </span>
            ) : (
              <a
                href="/api/auth/connect-github"
                className="text-accent hover:underline"
              >
                Connect GitHub
              </a>
            )}
          </div>
        </div>

        <div className="mb-6 space-y-3 text-sm">
          <span className="block text-muted">Appearance</span>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted">Theme</span>
            <PaletteSwitch label="Theme" />
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted">Mode</span>
            <ThemeSwitch label="Mode" />
          </div>
        </div>

        <form onSubmit={handleSetPassword} className="space-y-3">
          <h3 className="text-sm font-semibold text-ink">
            {user.hasPassword ? "Change Password" : "Set Password"}
          </h3>
          {user.hasPassword && (
            <input
              type="password"
              placeholder="Current password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              required
              className="w-full rounded border border-control bg-raised px-3 py-2 text-sm text-ink placeholder:text-subtle focus:border-ink"
            />
          )}
          <input
            type="password"
            placeholder="New password (min 8 characters)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            className="w-full rounded border border-control bg-raised px-3 py-2 text-sm text-ink placeholder:text-subtle focus:border-ink"
          />
          {error && <div className="text-sm text-danger">{error}</div>}
          {success && <div className="text-sm text-success">{success}</div>}
          <button
            type="submit"
            disabled={saving}
            className={buttonClasses({ variant: "primary" })}
          >
            {saving
              ? "Saving…"
              : user.hasPassword
                ? "Update Password"
                : "Set Password"}
          </button>
        </form>
      </div>
    </div>
  );
}
