import { Link } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowLeft, KeyRound } from "lucide-react";
import { BRAND } from "@/lib/brand";

// No email/SMS service is connected, so passwords are reset by the institute office:
// the admin uses "Login & Password" on the student/teacher and shares the new one.
export default function ForgotPassword() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-background via-background to-primary/5 p-4">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-2">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-primary shadow-lg mb-4">
            <KeyRound className="h-8 w-8 text-primary-foreground" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Forgot Password?</h1>
          <p className="text-muted-foreground text-sm">The {BRAND.name} office can reset it for you.</p>
        </div>

        <Card className="border-border/40 shadow-xl shadow-black/5">
          <CardHeader className="space-y-1 pb-4">
            <CardTitle className="text-lg">How to get a new password</CardTitle>
            <CardDescription>Passwords are reset by the institute, not by email.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <ul className="space-y-3">
              <li>
                <p className="font-medium text-foreground">Students and parents</p>
                <p className="text-muted-foreground">Ask the institute office to reset your password. They will tell you the new one.</p>
              </li>
              <li>
                <p className="font-medium text-foreground">Teachers and accounts staff</p>
                <p className="text-muted-foreground">Ask the institute admin to reset your password.</p>
              </li>
            </ul>
            <p className="text-xs text-muted-foreground border-t pt-3">
              When you log in with a reset password, you'll be asked to set your own new password.
            </p>
            <Link to="/login">
              <Button variant="outline" className="w-full">
                <ArrowLeft className="h-4 w-4 mr-2" />
                Back to Login
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
