import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { KeyRound, Loader2, LogOut } from "lucide-react";
import { toast } from "sonner";
import { changePasswordApi } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { BRAND } from "@/lib/brand";

/** Shown after logging in with a password the office gave out (new account or reset). */
export default function SetNewPassword() {
  const { user, logout, markPasswordChanged } = useAuth();
  const navigate = useNavigate();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);

  if (user && !user.must_change_password) return <Navigate to="/dashboard" replace />;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next.length < 8) return toast.error("New password must be at least 8 characters");
    if (next !== confirm) return toast.error("The two new passwords don't match");
    if (next === current) return toast.error("Choose a password different from the one you were given");
    setSaving(true);
    try {
      await changePasswordApi(current, next);
      markPasswordChanged();
      toast.success("Password set. Use your new password from now on.");
      navigate("/dashboard", { replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't change the password");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-background via-background to-primary/5 p-4">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-primary shadow-lg mb-4">
            <KeyRound className="h-8 w-8 text-primary-foreground" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Set your new password</h1>
          <p className="text-muted-foreground text-sm">
            Welcome to {BRAND.name}{user?.name ? `, ${user.name}` : ""}. Please choose your own password to continue.
          </p>
        </div>

        <Card className="border-border/40 shadow-xl shadow-black/5">
          <CardHeader className="space-y-1 pb-4">
            <CardTitle className="text-lg">Choose a password only you know</CardTitle>
            <CardDescription>At least 8 characters. Don't use your name or date of birth.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="current">Password you were given</Label>
                <Input id="current" type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} required autoFocus className="h-11" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="new">New password</Label>
                <Input id="new" type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} required className="h-11" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="confirm">Confirm new password</Label>
                <Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)} required className="h-11" />
              </div>
              <Button type="submit" className="w-full h-11" disabled={saving}>
                {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <KeyRound className="h-4 w-4 mr-2" />}
                Save and continue
              </Button>
              <Button type="button" variant="ghost" className="w-full" onClick={() => logout()}>
                <LogOut className="h-4 w-4 mr-2" /> Log out
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
