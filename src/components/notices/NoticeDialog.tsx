import { useState, useEffect } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { createNotice, updateNotice } from "@/lib/api";
import type { Notice } from "@/types";

const AUDIENCE_ROLES = [
  { value: "faculty", label: "Faculty" },
  { value: "student", label: "Students" },
  { value: "parent", label: "Parents" },
  { value: "accountant", label: "Accounts" },
];

interface NoticeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Notice being edited; null to create a new one. */
  notice: Notice | null;
  /** Required by the backend only when a super admin is acting on an institute. */
  instituteId?: string | null;
  onSuccess: () => void;
}

export function NoticeDialog({ open, onOpenChange, notice, instituteId, onSuccess }: NoticeDialogProps) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [priority, setPriority] = useState<Notice["priority"]>("medium");
  const [roles, setRoles] = useState<string[]>(AUDIENCE_ROLES.map(r => r.value));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTitle(notice?.title ?? "");
    setContent(notice?.content ?? "");
    setPriority(notice?.priority ?? "medium");
    const existing = notice?.target_roles?.filter(r => AUDIENCE_ROLES.some(a => a.value === r));
    setRoles(existing && existing.length > 0 ? existing : AUDIENCE_ROLES.map(r => r.value));
  }, [open, notice]);

  const toggleRole = (role: string, checked: boolean) =>
    setRoles(prev => (checked ? [...prev, role] : prev.filter(r => r !== role)));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !content.trim()) {
      toast.error("Title and content are required.");
      return;
    }
    if (roles.length === 0) {
      toast.error("Select at least one audience.");
      return;
    }
    const payload: Partial<Notice> = {
      title: title.trim(),
      content: content.trim(),
      priority,
      target_roles: roles,
      ...(instituteId ? { institute_id: instituteId } : {}),
    };
    try {
      setSaving(true);
      if (notice) await updateNotice(notice.id, payload);
      else await createNotice(payload);
      toast.success(notice ? "Notice updated" : "Notice published");
      onOpenChange(false);
      onSuccess();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save notice");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{notice ? "Edit Notice" : "Create Notice"}</DialogTitle>
            <DialogDescription>Notices are shown to the selected audience. Admins always see every notice.</DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="notice-title">Title *</Label>
            <Input id="notice-title" value={title} onChange={e => setTitle(e.target.value)} required />
          </div>

          <div className="space-y-2">
            <Label htmlFor="notice-content">Content *</Label>
            <Textarea id="notice-content" rows={5} value={content} onChange={e => setContent(e.target.value)} required />
          </div>

          <div className="space-y-2">
            <Label>Priority</Label>
            <Select value={priority} onValueChange={v => setPriority(v as Notice["priority"])}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="low">Low</SelectItem>
                <SelectItem value="medium">Medium</SelectItem>
                <SelectItem value="high">High</SelectItem>
                <SelectItem value="urgent">Urgent</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label>Audience</Label>
            <div className="grid grid-cols-2 gap-2">
              {AUDIENCE_ROLES.map(r => (
                <label key={r.value} className="flex items-center gap-2 text-sm cursor-pointer">
                  <Checkbox checked={roles.includes(r.value)} onCheckedChange={v => toggleRole(r.value, v === true)} />
                  {r.label}
                </label>
              ))}
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {notice ? "Save Changes" : "Publish"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
