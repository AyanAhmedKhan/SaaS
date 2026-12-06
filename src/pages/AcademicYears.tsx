import { useState, useEffect, useCallback } from "react";
import { Plus, Calendar, AlertCircle, Loader2, CheckCircle2, Archive, ArchiveRestore, CalendarDays, KeyRound, Check, Building2 } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/components/ui/dialog";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getAcademicYears, createAcademicYear, updateAcademicYear, archiveAcademicYear } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { InstituteSelector } from "@/components/InstituteSelector";
import type { AcademicYear, Institute } from "@/types";
import { format } from "date-fns";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";

const formSchema = z.object({
    name: z.string().min(2, "Name must be at least 2 characters."),
    start_date: z.string().min(1, "Start date is required"),
    end_date: z.string().min(1, "End date is required"),
    is_current: z.boolean().default(false),
}).refine((v) => !v.start_date || !v.end_date || v.end_date > v.start_date, {
    message: "End date must be after the start date",
    path: ["end_date"],
});

// The list API also returns how many classes and active students each year has
type YearRow = AcademicYear & { class_count?: number; active_student_count?: number };

export default function AcademicYears() {
    const { isRole } = useAuth();
    const { toast } = useToast();
    const [academicYears, setAcademicYears] = useState<YearRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [createOpen, setCreateOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [archiveTarget, setArchiveTarget] = useState<YearRow | null>(null);
    const [archiving, setArchiving] = useState(false);
    
    // Super admin institute selection
    const [selectedInstituteId, setSelectedInstituteId] = useState<string | null>(() => {
        if (isRole('super_admin')) {
            return localStorage.getItem('super_admin_selected_institute');
        }
        return null;
    });
    const [selectedInstitute, setSelectedInstitute] = useState<Institute | null>(null);

    const canManage = isRole('super_admin') || isRole('institute_admin');
    const isSuperAdmin = isRole('super_admin');

    const form = useForm<z.infer<typeof formSchema>>({
        resolver: zodResolver(formSchema),
        defaultValues: {
            name: "",
            start_date: "",
            end_date: "",
            is_current: false,
        },
    });

    const handleInstituteSelect = (instituteId: string | null, institute: Institute | null) => {
        setSelectedInstituteId(instituteId);
        setSelectedInstitute(institute);
        if (instituteId) {
            localStorage.setItem('super_admin_selected_institute', instituteId);
        } else {
            localStorage.removeItem('super_admin_selected_institute');
        }
    };

    const fetchData = useCallback(async () => {
        // For super admins, don't fetch if no institute is selected
        if (isSuperAdmin && !selectedInstituteId) {
            setLoading(false);
            setAcademicYears([]);
            return;
        }
        
        try {
            setLoading(true);
            setError(null);
            const res = await getAcademicYears(
                isSuperAdmin && selectedInstituteId 
                    ? { institute_id: selectedInstituteId } 
                    : undefined
            );
            if (res.success && res.data) {
                setAcademicYears(res.data.academicYears || []);
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : "Failed to load academic years";
            setError(message);
        } finally {
            setLoading(false);
        }
    }, [isSuperAdmin, selectedInstituteId]);

    useEffect(() => {
        fetchData();
    }, [fetchData]);

    const onSubmit = async (values: z.infer<typeof formSchema>) => {
        if (!canManage) return;
        try {
            setSubmitting(true);
            const formattedData = {
                ...values,
                ...(isSuperAdmin && selectedInstituteId ? { institute_id: selectedInstituteId } : {}),
            };
            const res = await createAcademicYear(formattedData);

            if (res.success) {
                toast({ title: "Success", description: "Academic year created successfully." });
                setCreateOpen(false);
                form.reset();
                fetchData();
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : "Failed to create academic year";
            toast({ title: "Error", description: message, variant: "destructive" });
        } finally {
            setSubmitting(false);
        }
    };

    const handleSetCurrent = async (id: string) => {
        if (!canManage) return;
        try {
            const res = await updateAcademicYear(id, { is_current: true });
            if (res.success) {
                toast({ title: "Success", description: "Updated current academic year." });
                fetchData();
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : "Failed to set current year";
            toast({ title: "Error", description: message, variant: "destructive" });
        }
    };

    const handleArchive = async (id: string) => {
        if (!canManage) return;
        try {
            setArchiving(true);
            const res = await archiveAcademicYear(id);
            if (res.success) {
                toast({ title: "Success", description: "Academic year archived. You can unarchive it any time." });
                setArchiveTarget(null);
                fetchData();
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : "Failed to archive year";
            toast({ title: "Error", description: message, variant: "destructive" });
        } finally {
            setArchiving(false);
        }
    };

    const handleUnarchive = async (ay: YearRow) => {
        if (!canManage) return;
        try {
            const res = await updateAcademicYear(ay.id, { is_archived: false });
            if (res.success) {
                toast({ title: "Success", description: `${ay.name} is open again. Its classes are back in the pickers.` });
                fetchData();
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : "Failed to unarchive year";
            toast({ title: "Error", description: message, variant: "destructive" });
        }
    };

    return (
        <DashboardLayout>
            <div className="space-y-6 page-enter">
                {/* Header */}
                <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                    <div>
                        <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight">Academic Sessions</h1>
                        <p className="text-muted-foreground text-sm">Manage academic years and session transitions.</p>
                    </div>
                    <div className="flex items-center gap-3">
                        {isSuperAdmin && (
                            <InstituteSelector
                                selectedInstituteId={selectedInstituteId}
                                onSelectInstitute={handleInstituteSelect}
                            />
                        )}
                        {canManage && (!isSuperAdmin || selectedInstituteId) && (
                            <Dialog open={createOpen} onOpenChange={setCreateOpen}>
                                <DialogTrigger asChild>
                                    <Button className="shrink-0 rounded-xl bg-gradient-to-r from-primary to-blue-600 hover:from-primary/90 hover:to-blue-600/90 shadow-md">
                                        <Plus className="h-4 w-4 mr-2" />
                                        New Academic Year
                                    </Button>
                                </DialogTrigger>
                            <DialogContent className="sm:max-w-[425px]">
                                <DialogHeader>
                                    <DialogTitle>Create Academic Year</DialogTitle>
                                    <DialogDescription>
                                        Define a new academic session. This will allow you to onboard students to this specific year.
                                    </DialogDescription>
                                </DialogHeader>
                                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 pt-4">
                                    <div className="space-y-2">
                                        <Label htmlFor="name">Session Name (e.g. 2024-2025)</Label>
                                        <Input id="name" {...form.register("name")} placeholder="2024-2025" />
                                        {form.formState.errors.name && (
                                            <p className="text-sm border-destructive text-destructive">{form.formState.errors.name.message}</p>
                                        )}
                                    </div>
                                    <div className="grid grid-cols-2 gap-4">
                                        <div className="space-y-2">
                                            <Label htmlFor="start_date">Start Date</Label>
                                            <Input id="start_date" type="date" {...form.register("start_date")} />
                                            {form.formState.errors.start_date && (
                                                <p className="text-sm text-destructive">{form.formState.errors.start_date.message}</p>
                                            )}
                                        </div>
                                        <div className="space-y-2">
                                            <Label htmlFor="end_date">End Date</Label>
                                            <Input id="end_date" type="date" {...form.register("end_date")} />
                                            {form.formState.errors.end_date && (
                                                <p className="text-sm text-destructive">{form.formState.errors.end_date.message}</p>
                                            )}
                                        </div>
                                    </div>
                                    <div className="flex items-center space-x-2 border rounded-lg p-3">
                                        <input
                                            type="checkbox"
                                            id="is_current"
                                            className="rounded border-gray-300 text-primary focus:ring-primary"
                                            {...form.register("is_current")}
                                        />
                                        <div className="grid gap-1.5 leading-none">
                                            <label htmlFor="is_current" className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
                                                Set as Current Session
                                            </label>
                                            <p className="text-xs text-muted-foreground">
                                                This immediately makes this year the default global session across the portal.
                                            </p>
                                        </div>
                                    </div>
                                    <DialogFooter className="pt-4">
                                        <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
                                        <Button type="submit" disabled={submitting}>
                                            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                            Create Session
                                        </Button>
                                    </DialogFooter>
                                </form>
                            </DialogContent>
                        </Dialog>
                    )}
                    </div>
                </div>

                {/* Super Admin: No Institute Selected */}
                {isSuperAdmin && !selectedInstituteId && !loading && (
                    <div className="text-center py-20 border rounded-xl bg-gradient-to-br from-primary/5 to-blue-500/5 shadow-sm">
                        <div className="h-20 w-20 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-5">
                            <Building2 className="h-10 w-10 text-primary/60" />
                        </div>
                        <h3 className="text-xl font-semibold mb-2">Select an Institute</h3>
                        <p className="text-muted-foreground text-sm font-medium mb-6 max-w-md mx-auto">
                            Please select an institute from the dropdown above to view and manage its academic years.
                        </p>
                    </div>
                )}

                {/* Loading */}
                {loading && (
                    <div className="flex items-center justify-center h-40 gap-3">
                        <Loader2 className="h-6 w-6 animate-spin text-primary" />
                        <p className="text-muted-foreground text-sm">Loading academic years...</p>
                    </div>
                )}

                {/* Error */}
                {error && !loading && (
                    <div className="flex flex-col items-center justify-center h-40 text-center gap-3">
                        <AlertCircle className="h-8 w-8 text-destructive/60" />
                        <p className="text-muted-foreground text-sm">{error}</p>
                        <Button variant="outline" size="sm" onClick={fetchData}>Try Again</Button>
                    </div>
                )}

                {/* Academic Years List */}
                {!loading && !error && (
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                        {academicYears.map((ay, idx) => {
                            const startDate = new Date(ay.start_date);
                            const endDate = new Date(ay.end_date);
                            return (
                                <Card
                                    key={ay.id}
                                    className={`relative overflow-hidden hover:shadow-card-hover transition-all duration-300 animate-scale-in group ${ay.is_current ? 'border-primary shadow-sm' : ''} ${ay.is_archived ? 'opacity-70' : ''}`}
                                    style={{ animationDelay: `${idx * 50}ms` }}
                                >
                                    {ay.is_current && (
                                        <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-primary to-blue-500" />
                                    )}
                                    <CardHeader className="pb-3">
                                        <div className="flex justify-between items-start">
                                            <div className="flex items-center gap-3">
                                                <div className={`h-10 w-10 rounded-xl flex items-center justify-center group-hover:scale-105 transition-transform ${ay.is_current ? 'bg-primary/10' : 'bg-muted'}`}>
                                                    <CalendarDays className={`h-5 w-5 ${ay.is_current ? 'text-primary' : 'text-muted-foreground'}`} />
                                                </div>
                                                <div>
                                                    <CardTitle className="text-lg">{ay.name}</CardTitle>
                                                    <CardDescription className="text-xs pt-1">
                                                        {format(startDate, 'MMM d, yyyy')} - {format(endDate, 'MMM d, yyyy')}
                                                    </CardDescription>
                                                </div>
                                            </div>
                                            <div className="flex flex-col gap-2 items-end">
                                                {ay.is_current && <Badge className="bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20"><CheckCircle2 className="w-3 h-3 mr-1" /> Current</Badge>}
                                                {ay.is_archived && <Badge variant="secondary"><Archive className="w-3 h-3 mr-1" /> Archived</Badge>}
                                                {!ay.is_current && !ay.is_archived && <Badge variant="outline" className="text-muted-foreground">Inactive</Badge>}
                                            </div>
                                        </div>
                                    </CardHeader>
                                    <CardContent className="pt-2">
                                        <div className="flex items-center justify-end gap-2 border-t pt-4">
                                            {!ay.is_current && !ay.is_archived && canManage && (
                                                <>
                                                    <Button variant="outline" size="sm" onClick={() => handleSetCurrent(ay.id)}>
                                                        <Check className="h-4 w-4 mr-1.5 text-emerald-500" />
                                                        Set Current
                                                    </Button>
                                                    <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive hover:bg-destructive/10" onClick={() => setArchiveTarget(ay)}>
                                                        <Archive className="h-4 w-4 mr-1.5" />
                                                        Archive
                                                    </Button>
                                                </>
                                            )}
                                            {ay.is_archived && canManage && (
                                                <Button variant="outline" size="sm" onClick={() => handleUnarchive(ay)}>
                                                    <ArchiveRestore className="h-4 w-4 mr-1.5" />
                                                    Unarchive
                                                </Button>
                                            )}
                                            {ay.is_current && canManage && (
                                                <Button variant="ghost" size="sm" className="w-full text-primary hover:text-primary hover:bg-primary/10" asChild>
                                                    {/* Using asChild and onClick or routing to students with a filter? Here we could open year-end transition modal in future */}
                                                    <div className="text-xs font-medium cursor-help" title="To change current year, set another year as current.">Global Active Session</div>
                                                </Button>
                                            )}
                                        </div>
                                    </CardContent>
                                </Card>
                            );
                        })}
                    </div>
                )}

                {!loading && !error && academicYears.length === 0 && (
                    <div className="text-center py-16 border rounded-xl bg-card/50 shadow-sm">
                        <div className="h-16 w-16 rounded-2xl bg-muted/50 flex items-center justify-center mx-auto mb-4">
                            <Calendar className="h-8 w-8 text-muted-foreground/30" />
                        </div>
                        <h3 className="text-lg font-semibold mb-1">No Academic Sessions</h3>
                        <p className="text-muted-foreground text-sm font-medium mb-4">You haven't added any academic years yet.</p>
                        {canManage && (
                            <Button onClick={() => setCreateOpen(true)}>Create First Session</Button>
                        )}
                    </div>
                )}
            </div>

            {/* Archive confirmation */}
            <AlertDialog open={!!archiveTarget} onOpenChange={(open) => { if (!open && !archiving) setArchiveTarget(null); }}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Archive {archiveTarget?.name}?</AlertDialogTitle>
                        <AlertDialogDescription asChild>
                            <div className="space-y-2 text-sm text-muted-foreground">
                                <p>
                                    Its {archiveTarget?.class_count ?? ""} class{archiveTarget?.class_count === 1 ? "" : "es"} will disappear from class lists
                                    and pickers (students, attendance, fees, timetable). Nothing is deleted, and you can unarchive it later.
                                </p>
                                {(archiveTarget?.active_student_count ?? 0) > 0 && (
                                    <p className="font-medium text-destructive">
                                        {archiveTarget?.active_student_count} active student{archiveTarget?.active_student_count === 1 ? " is" : "s are"} still
                                        in this year. Promote or move them to another year's classes first.
                                    </p>
                                )}
                            </div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={archiving}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            disabled={archiving}
                            onClick={(e) => {
                                e.preventDefault(); // keep the dialog open until the archive finishes
                                if (archiveTarget) void handleArchive(archiveTarget.id);
                            }}
                        >
                            {archiving && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                            Archive
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </DashboardLayout>
    );
}
