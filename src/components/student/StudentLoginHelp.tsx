import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Copy, HelpCircle, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { BRAND } from "@/lib/brand";

/** Instructions the office can read out or post in the class WhatsApp group. */
function instructions() {
  const url = `${window.location.origin}/login`;
  return [
    `How to log in to the ${BRAND.name} portal`,
    ``,
    `1. Open ${url} and choose "Student".`,
    `2. Login ID: your email (the one you gave the office).`,
    `3. First-time password: your first name + date of birth (DDMMYYYY), all small letters, no spaces.`,
    `   Example: Rahul, born 15-08-2010 → rahul15082010`,
    `   (If the office doesn't have your date of birth: first name + father's first name, e.g. rahulsuresh)`,
    `4. You will be asked to set your own new password. Remember it.`,
    ``,
    `Parents: choose "Parent", Login ID = parent email. The office gives you your own first-time password.`,
    `Forgot your password? Ask the office to reset it.`,
  ].join("\n");
}

export function StudentLoginHelp() {
  const text = instructions();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" className="shrink-0 rounded-xl">
          <HelpCircle className="h-4 w-4 mr-2" />
          How students log in
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>How students and parents log in</DialogTitle>
          <DialogDescription>Tell students this, or post it in the class WhatsApp group.</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <div className="rounded-lg border p-3 space-y-1.5">
            <p className="font-medium">Students</p>
            <p><span className="text-muted-foreground">Login ID:</span> their email</p>
            <p>
              <span className="text-muted-foreground">First password:</span> first name + date of birth (DDMMYYYY), small letters.
              <br /><span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded">Rahul, 15-08-2010 → rahul15082010</span>
            </p>
            <p className="text-xs text-muted-foreground">
              No date of birth saved: first name + father's first name (<span className="font-mono">rahulsuresh</span>).
              Very short names may get a random password instead: the app shows it when you add the student.
            </p>
          </div>
          <div className="rounded-lg border p-3 space-y-1.5">
            <p className="font-medium">Parents</p>
            <p><span className="text-muted-foreground">Login ID:</span> the parent email saved for the student.</p>
            <p>
              <span className="text-muted-foreground">First password:</span> a separate one the app creates (e.g. <span className="font-mono">Sure@4821</span>), shown when you add the student or use the parent's <span className="font-medium">Login &amp; Password</span>.
              Parents don't share the child's password, so a child can't sign in as the parent.
            </p>
            <p className="text-xs text-muted-foreground">Brothers and sisters with the same parent email share one parent login.</p>
          </div>
          <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-1">
            <li>At the first login everyone must set their own new password.</li>
            <li>Forgot password: Students page → student's ⋮ menu → <span className="font-medium">Login &amp; Password (reset)</span>. It goes back to the first password above, and they set a new one again.</li>
            <li>A student added without a login: same menu → <span className="font-medium">Login &amp; Password (create)</span>.</li>
          </ul>
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={() => navigator.clipboard.writeText(text).then(() => toast.success("Instructions copied"), () => toast.error("Couldn't copy"))}>
            <Copy className="h-4 w-4 mr-1.5" /> Copy for WhatsApp group
          </Button>
          <Button variant="outline" asChild>
            <a href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer">
              <MessageCircle className="h-4 w-4 mr-1.5" /> Share on WhatsApp
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
