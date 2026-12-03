import { useState, useEffect, useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import {
    getAccountants, createAccountant, updateAccountant, resetAccountantPassword,
    type AccountantUser,
} from "@/lib/api";
import { Wallet, Loader2, Plus, KeyRound, X } from "lucide-react";

const MIN_PASSWORD_LENGTH = 8;
const EMPTY_FORM = { name: "", email: "", phone: "", password: "" };

function errorMessage(err: unknown, fallback: string) {
    return err instanceof Error ? err.message : fallback;
}

/** Institute admin: create and manage logins for the accounts section. */
export function AccountantLogins() {
    const { toast } = useToast();
    const { institute } = useAuth();

    const [accountants, setAccountants] = useState<AccountantUser[]>([]);
    const [loading, setLoading] = useState(true);
    const [showForm, setShowForm] = useState(false);
    const [form, setForm] = useState(EMPTY_FORM);
    const [saving, setSaving] = useState(false);
    const [togglingId, setTogglingId] = useState<string | null>(null);
    const [resetFor, setResetFor] = useState<AccountantUser | null>(null);
    const [newPassword, setNewPassword] = useState("");
    const [resetting, setResetting] = useState(false);

    const load = useCallback(async () => {
        try {
            setLoading(true);
            const res = await getAccountants();
            setAccountants(res.data?.accountants || []);
        } catch (err) {
            toast({ title: "Error", description: errorMessage(err, "Failed to load accounts logins."), variant: "destructive" });
        } finally {
            setLoading(false);
        }
    }, [toast]);

    useEffect(() => { load(); }, [load]);

    const handleCreate = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!form.name.trim() || !form.email.trim()) {
            toast({ title: "Error", description: "Name and email are required.", variant: "destructive" });
            return;
        }
        if (form.password.length < MIN_PASSWORD_LENGTH) {
            toast({ title: "Error", description: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, variant: "destructive" });
            return;
        }
        try {
            setSaving(true);
            await createAccountant({
                name: form.name.trim(),
                email: form.email.trim(),
                phone: form.phone.trim() || undefined,
                password: form.password,
            });
            toast({ title: "Login created", description: `${form.name.trim()} can now sign in under Staff / Admin → Accounts.` });
            setForm(EMPTY_FORM);
            setShowForm(false);
            load();
        } catch (err) {
            toast({ title: "Error", description: errorMessage(err, "Failed to create login."), variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    const handleToggleActive = async (acc: AccountantUser, isActive: boolean) => {
        try {
            setTogglingId(acc.id);
            await updateAccountant(acc.id, { is_active: isActive });
            setAccountants(list => list.map(a => (a.id === acc.id ? { ...a, is_active: isActive } : a)));
            toast({ title: isActive ? "Login enabled" : "Login disabled", description: acc.name });
        } catch (err) {
            toast({ title: "Error", description: errorMessage(err, "Failed to update login."), variant: "destructive" });
        } finally {
            setTogglingId(null);
        }
    };

    const handleResetPassword = async () => {
        if (!resetFor) return;
        if (newPassword.length < MIN_PASSWORD_LENGTH) {
            toast({ title: "Error", description: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, variant: "destructive" });
            return;
        }
        try {
            setResetting(true);
            await resetAccountantPassword(resetFor.id, newPassword);
            toast({ title: "Password updated", description: `Share the new password with ${resetFor.name}.` });
            setResetFor(null);
            setNewPassword("");
        } catch (err) {
            toast({ title: "Error", description: errorMessage(err, "Failed to update password."), variant: "destructive" });
        } finally {
            setResetting(false);
        }
    };

    return (
        <Card className="border-border/40 shadow-sm overflow-hidden">
            <CardHeader className="bg-muted/30 pb-4 border-b">
                <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-accent/15 rounded-xl">
                            <Wallet className="h-5 w-5 text-accent" />
                        </div>
                        <div>
                            <CardTitle className="text-lg">Accounts Logins</CardTitle>
                            <CardDescription className="mt-1">
                                Accounts staff can record and edit fee payments and fee structures, see defaulters and a
                                read-only student list. They can't delete fee records or see academic data.
                            </CardDescription>
                        </div>
                    </div>
                    {!showForm && (
                        <Button size="sm" onClick={() => setShowForm(true)} className="shrink-0">
                            <Plus className="h-4 w-4 mr-1.5" /> Add
                        </Button>
                    )}
                </div>
            </CardHeader>

            <CardContent className="p-4 sm:p-6 space-y-4">
                {showForm && (
                    <form onSubmit={handleCreate} className="rounded-xl border border-border/60 p-4 space-y-3">
                        <div className="flex items-center justify-between">
                            <p className="text-sm font-semibold">New accounts login</p>
                            <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}>
                                <X className="h-4 w-4" />
                            </Button>
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="acc-name" className="text-xs">Full name</Label>
                                <Input id="acc-name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} required />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="acc-email" className="text-xs">Email (used to sign in)</Label>
                                <Input id="acc-email" type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} required />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="acc-phone" className="text-xs">Phone (optional)</Label>
                                <Input id="acc-phone" type="tel" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="acc-password" className="text-xs">Password (min {MIN_PASSWORD_LENGTH} characters)</Label>
                                <Input id="acc-password" type="text" autoComplete="new-password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} required />
                            </div>
                        </div>
                        <div className="flex justify-end">
                            <Button type="submit" size="sm" disabled={saving}>
                                {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
                                Create login
                            </Button>
                        </div>
                    </form>
                )}

                {loading ? (
                    <div className="flex justify-center py-8">
                        <Loader2 className="h-6 w-6 animate-spin text-primary" />
                    </div>
                ) : accountants.length === 0 ? (
                    <p className="text-sm text-muted-foreground text-center py-6">
                        No accounts logins yet. Use <span className="font-semibold">Add</span> to create one.
                    </p>
                ) : (
                    <ul className="divide-y divide-border/60">
                        {accountants.map(acc => (
                            <li key={acc.id} className="flex flex-col sm:flex-row sm:items-center gap-3 py-3">
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                        <p className="font-medium truncate">{acc.name}</p>
                                        <Badge variant={acc.is_active ? "secondary" : "outline"} className="text-[10px]">
                                            {acc.is_active ? "Active" : "Disabled"}
                                        </Badge>
                                    </div>
                                    <p className="text-xs text-muted-foreground truncate">
                                        {acc.email}{acc.phone ? ` · ${acc.phone}` : ""}
                                        {" · "}
                                        {acc.last_login ? `Last login ${new Date(acc.last_login).toLocaleDateString()}` : "Never logged in"}
                                    </p>
                                </div>
                                <div className="flex items-center gap-3">
                                    <Button variant="outline" size="sm" onClick={() => { setResetFor(acc); setNewPassword(""); }}>
                                        <KeyRound className="h-3.5 w-3.5 mr-1.5" /> Reset password
                                    </Button>
                                    <div className="flex items-center gap-2">
                                        {togglingId === acc.id && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                                        <Switch
                                            checked={acc.is_active}
                                            disabled={togglingId === acc.id}
                                            onCheckedChange={checked => handleToggleActive(acc, checked)}
                                            aria-label={acc.is_active ? `Disable ${acc.name}` : `Enable ${acc.name}`}
                                        />
                                    </div>
                                </div>
                            </li>
                        ))}
                    </ul>
                )}

                {institute?.code && (
                    <p className="text-xs text-muted-foreground border-t pt-3">
                        They sign in from <span className="font-medium">Staff / Admin → Accounts</span> with institute code{" "}
                        <code className="bg-muted px-1.5 py-0.5 rounded font-mono">{institute.code}</code>.
                    </p>
                )}
            </CardContent>

            <Dialog open={!!resetFor} onOpenChange={open => { if (!open) setResetFor(null); }}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>Reset password</DialogTitle>
                        <DialogDescription>Set a new password for {resetFor?.name}. Share it with them directly.</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-1.5">
                        <Label htmlFor="acc-new-password" className="text-xs">New password (min {MIN_PASSWORD_LENGTH} characters)</Label>
                        <Input id="acc-new-password" type="text" autoComplete="new-password" value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setResetFor(null)}>Cancel</Button>
                        <Button onClick={handleResetPassword} disabled={resetting}>
                            {resetting && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
                            Save password
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </Card>
    );
}
