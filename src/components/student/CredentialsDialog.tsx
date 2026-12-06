import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Copy, Download, KeyRound, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { BRAND } from "@/lib/brand";
import type { BulkCredentialRow, StudentCredentials } from "@/lib/api";

const loginUrl = () => `${window.location.origin}/login`;

/** wa.me needs the number with country code; assume India for 10-digit numbers. */
function waNumber(phone?: string | null) {
  const digits = (phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  return digits;
}

const ROLE = {
  student: { label: "Student", tab: "Student" },
  parent: { label: "Parent", tab: "Parent" },
  faculty: { label: "Teacher", tab: "Staff / Admin" },
} as const;

function shareText(c: StudentCredentials) {
  const r = ROLE[c.role ?? "student"];
  const lines = [
    `Welcome to ${BRAND.name}!`,
    ``,
    `${r.label} login for ${c.name}:`,
    `Website: ${loginUrl()} (choose ${r.tab})`,
    `Login ID: ${c.login_id}`,
    `Password: ${c.password}`,
  ];
  if (c.parent_login) {
    lines.push(``, `Parent login (choose Parent):`, `Login ID: ${c.parent_login.login_id}`);
    lines.push(`Password: ${c.parent_login.password ?? "same as your existing parent login"}`);
  }
  lines.push(``, `You'll be asked to set your own password the first time you log in.`);
  return lines.join("\n");
}

function copy(text: string, what = "Copied") {
  navigator.clipboard.writeText(text).then(() => toast.success(what), () => toast.error("Couldn't copy. Select the text and copy it manually."));
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2">
      <div className="min-w-0">
        <p className="text-[11px] text-muted-foreground">{label}</p>
        <p className="font-mono text-sm break-all select-all">{value}</p>
      </div>
      <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0" onClick={() => copy(value, `${label} copied`)}>
        <Copy className="h-4 w-4" />
      </Button>
    </div>
  );
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** One student (after adding or resetting) */
  credentials?: StudentCredentials | null;
  /** Many students (after a CSV import) */
  bulk?: BulkCredentialRow[] | null;
}

/** Shows new login details once, with copy, WhatsApp share and CSV download. */
export function CredentialsDialog({ open, onOpenChange, credentials, bulk }: Props) {
  const downloadCsv = () => {
    if (!bulk?.length) return;
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const header = ["Name", "Roll No", "Login ID", "Password", "Phone", "Parent Login ID", "Parent Password", "Note"];
    const rows = bulk.map(r => [r.name, r.roll_number, r.login_id, r.password, r.phone, r.parent_login_id, r.parent_password, r.note]);
    const csv = [header, ...rows].map(r => r.map(esc).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `student-logins-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };

  const single = credentials && credentials.login_id && credentials.password ? credentials : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={bulk ? "sm:max-w-3xl" : "sm:max-w-md"}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-primary" />
            {single ? `Login details: ${single.name}` : `Student logins (${bulk?.filter(r => r.password).length ?? 0})`}
          </DialogTitle>
          <DialogDescription>
            Share these now: the password can't be shown again. If it's forgotten, use
            <span className="font-medium"> Login &amp; Password</span> in the person's menu to set a new one.
            They must set their own password the first time they log in. The WhatsApp button opens
            WhatsApp with the message ready; you press send.
          </DialogDescription>
        </DialogHeader>

        {single && (
          <div className="space-y-2">
            <Field label="Website" value={loginUrl()} />
            <Field label={`${ROLE[single.role ?? "student"].label} Login ID`} value={single.login_id!} />
            <Field label="Password" value={single.password!} />
            {single.parent_login && (
              <div className="pt-2 space-y-2">
                <p className="text-xs font-medium text-muted-foreground">Parent login (Parent tab on the login page)</p>
                <Field label="Parent Login ID" value={single.parent_login.login_id} />
                {single.parent_login.password
                  ? <Field label="Parent Password" value={single.parent_login.password} />
                  : <p className="text-xs text-muted-foreground">This parent already had a login; their password was not changed.</p>}
              </div>
            )}
          </div>
        )}

        {bulk && (
          <div className="max-h-[50vh] overflow-auto rounded-lg border">
            <table className="w-full text-xs">
              <thead className="bg-muted sticky top-0">
                <tr className="text-left">
                  {["Name", "Roll", "Login ID", "Password", "Parent Login", "Parent Password"].map(h => <th key={h} className="px-2 py-1.5 font-medium">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {bulk.map((r, i) => (
                  <tr key={i} className="border-t">
                    <td className="px-2 py-1.5">{r.name}</td>
                    <td className="px-2 py-1.5">{r.roll_number}</td>
                    <td className="px-2 py-1.5 font-mono">{r.login_id ?? <span className="text-muted-foreground">{r.note}</span>}</td>
                    <td className="px-2 py-1.5 font-mono">{r.password ?? "-"}</td>
                    <td className="px-2 py-1.5 font-mono">{r.parent_login_id ?? "-"}</td>
                    <td className="px-2 py-1.5 font-mono">{r.parent_password ?? "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2 flex-wrap">
          {single && (
            <>
              <Button type="button" variant="outline" onClick={() => copy(shareText(single), "Login message copied")}>
                <Copy className="h-4 w-4 mr-1.5" /> Copy message
              </Button>
              <Button type="button" variant="outline" asChild>
                <a href={`https://wa.me/${waNumber(single.phone)}?text=${encodeURIComponent(shareText(single))}`} target="_blank" rel="noreferrer">
                  <MessageCircle className="h-4 w-4 mr-1.5" /> WhatsApp {ROLE[single.role ?? "student"].label.toLowerCase()}
                </a>
              </Button>
              {single.parent_phone && (
                <Button type="button" variant="outline" asChild>
                  <a href={`https://wa.me/${waNumber(single.parent_phone)}?text=${encodeURIComponent(shareText(single))}`} target="_blank" rel="noreferrer">
                    <MessageCircle className="h-4 w-4 mr-1.5" /> WhatsApp parent
                  </a>
                </Button>
              )}
            </>
          )}
          {bulk && (
            <Button type="button" variant="outline" onClick={downloadCsv}>
              <Download className="h-4 w-4 mr-1.5" /> Download CSV
            </Button>
          )}
          <Button type="button" onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
