import { useState, useEffect, useCallback, useRef } from "react";
import { Search, MoreVertical, Mail, Loader2, AlertCircle, GraduationCap, Building2 } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { getStudents, getClasses, updateStudent, deleteStudent, createStudentLogin, type StudentCredentials } from "@/lib/api";
import { ConfirmDeleteDialog } from "@/components/ConfirmDeleteDialog";
import { CredentialsDialog } from "@/components/student/CredentialsDialog";
import { StudentLoginHelp } from "@/components/student/StudentLoginHelp";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { InstituteSelector } from "@/components/InstituteSelector";
import type { Student, Class as ClassType, Institute } from "@/types";
import { BulkImportDialog } from "@/components/student/BulkImportDialog";
import { BulkPromoteDialog } from "@/components/student/BulkPromoteDialog";
import { AddStudentDialog } from "@/components/student/AddStudentDialog";
import { EditStudentDialog } from "@/components/student/EditStudentDialog";
import { StudentAttendanceDialog } from "@/components/student/StudentAttendanceDialog";
import { StudentReportsDialog } from "@/components/student/StudentReportsDialog";
import { LinkParentDialog } from "@/components/student/LinkParentDialog";

const PAGE_SIZE = 60; // students per "Load more"
const MAX_LIMIT = 1000; // most the API returns in one request

// The list API also returns the class's section as class_section
type StudentRow = Student & { class_section?: string };

export default function Students() {
  const { isRole } = useAuth();
  const [searchQuery, setSearchQuery] = useState("");
  const [classFilter, setClassFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const pagesLoaded = useRef(1); // pages of PAGE_SIZE currently shown
  const requestSeq = useRef(0); // ignore answers that arrive after the filters changed
  const [classes, setClasses] = useState<ClassType[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [promoteOpen, setPromoteOpen] = useState(false);

  // Dialog states for student actions
  const [editStudent, setEditStudent] = useState<Student | null>(null);
  const [attendanceStudent, setAttendanceStudent] = useState<Student | null>(null);
  const [reportsStudent, setReportsStudent] = useState<Student | null>(null);
  const [linkParentStudent, setLinkParentStudent] = useState<Student | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Student | null>(null);
  const [credentials, setCredentials] = useState<StudentCredentials | null>(null);

  // Create a login for the student, or set a new password, and show it to share
  const handleLoginAccess = async (student: Student, target: 'student' | 'parent' = 'student') => {
    const hasLogin = target === 'parent' ? !!student.parent_id : !!student.user_id;
    const who = target === 'parent' ? `${student.name}'s parent` : student.name;
    if (hasLogin && !window.confirm(`Set a new password for ${who}? The current password will stop working.`)) return;
    try {
      const res = await createStudentLogin(student.id, target);
      const creds = res.success ? res.data?.credentials : null;
      if (creds && !creds.password) {
        // Parent already had a login through a brother/sister: only linked, password unchanged
        toast({ title: "Linked to the parent's existing login", description: `${creds.login_id} already has a parent login. Their password was not changed. Use Login & Password again to set a new one.` });
        fetchData();
      } else if (creds) {
        setCredentials(creds);
        if (!hasLogin) fetchData();
      }
    } catch (err) {
      toast({ title: "Couldn't set up the login", description: err instanceof Error ? err.message : "Please try again.", variant: "destructive" });
    }
  };
  const [aiToggleLoading, setAiToggleLoading] = useState<Record<string, boolean>>({});
  const { toast } = useToast();

  // Super admin institute selection
  const isSuperAdmin = isRole('super_admin');
  const [selectedInstituteId, setSelectedInstituteId] = useState<string | null>(() => {
    if (isSuperAdmin) {
      return localStorage.getItem('super_admin_selected_institute');
    }
    return null;
  });
  const [selectedInstitute, setSelectedInstitute] = useState<Institute | null>(null);

  const canCreate = isRole('super_admin', 'institute_admin', 'faculty');
  // Bulk import and bulk promote/graduate/transfer are admin-only on the server
  const canBulk = isRole('super_admin', 'institute_admin');
  const isAccountant = isRole('accountant');

  const handleInstituteSelect = (instituteId: string | null, institute: Institute | null) => {
    setSelectedInstituteId(instituteId);
    setSelectedInstitute(institute);
    if (instituteId) {
      localStorage.setItem('super_admin_selected_institute', instituteId);
    } else {
      localStorage.removeItem('super_admin_selected_institute');
    }
  };

  const listParams = useCallback(() => {
    const params: Record<string, string> = { status: statusFilter }; // "all" = every status; the API defaults to active only
    if (searchQuery) params.search = searchQuery;
    if (classFilter !== "all") params.class_id = classFilter;
    if (isSuperAdmin && selectedInstituteId) params.institute_id = selectedInstituteId;
    return params;
  }, [searchQuery, classFilter, statusFilter, isSuperAdmin, selectedInstituteId]);

  // A refresh (after an edit, import, ...) keeps the pages already shown;
  // a filter change ({ reset: true }) starts again at the first page.
  const fetchData = useCallback(async (opts?: { reset?: boolean }) => {
    const seq = ++requestSeq.current;
    // For super admins, don't fetch if no institute is selected
    if (isSuperAdmin && !selectedInstituteId) {
      setLoading(false);
      setStudents([]);
      setTotal(0);
      setClasses([]);
      return;
    }
    if (opts?.reset === true) pagesLoaded.current = 1;
    const pages = Math.max(1, Math.min(pagesLoaded.current, Math.floor(MAX_LIMIT / PAGE_SIZE)));

    try {
      setLoading(true);
      setError(null);
      const [studentRes, classRes] = await Promise.all([
        getStudents({ ...listParams(), page: "1", limit: String(pages * PAGE_SIZE) }),
        getClasses(isSuperAdmin && selectedInstituteId ? { institute_id: selectedInstituteId } : undefined),
      ]);
      if (seq !== requestSeq.current) return;

      if (studentRes.success && studentRes.data) {
        const list: StudentRow[] = studentRes.data.students || [];
        setStudents(list);
        setTotal(studentRes.data.pagination?.total ?? list.length);
        pagesLoaded.current = pages;
      }
      if (classRes.success && classRes.data) {
        setClasses((classRes.data as { classes: ClassType[] }).classes || []);
      }
    } catch (err) {
      if (seq !== requestSeq.current) return;
      const message = err instanceof Error ? err.message : 'Failed to load students';
      setError(message);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [listParams, isSuperAdmin, selectedInstituteId]);

  useEffect(() => {
    const debounce = setTimeout(() => fetchData({ reset: true }), 300);
    return () => clearTimeout(debounce);
  }, [fetchData]);

  const loadMore = async () => {
    const seq = requestSeq.current;
    const next = pagesLoaded.current + 1;
    setLoadingMore(true);
    try {
      const res = await getStudents({ ...listParams(), page: String(next), limit: String(PAGE_SIZE) });
      if (seq !== requestSeq.current || !res.success || !res.data) return;
      const more: StudentRow[] = res.data.students || [];
      setStudents(prev => {
        const seen = new Set(prev.map(s => s.id));
        return [...prev, ...more.filter(s => !seen.has(s.id))];
      });
      if (res.data.pagination) setTotal(res.data.pagination.total);
      pagesLoaded.current = next;
    } catch (err) {
      toast({ title: "Couldn't load more students", description: err instanceof Error ? err.message : "Please try again.", variant: "destructive" });
    } finally {
      setLoadingMore(false);
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'active': return "bg-emerald-500/10 text-emerald-600";
      case 'inactive': return "bg-muted text-muted-foreground";
      case 'graduated': return "bg-blue-500/10 text-blue-600";
      case 'transferred': return "bg-amber-500/10 text-amber-600";
      default: return "";
    }
  };

  const toggleSelection = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allSelected = students.length > 0 && students.length >= total && students.every(s => selectedIds.has(s.id));

  // Select every student matching the filters (loading the rest of the list first)
  const toggleAll = async () => {
    if (allSelected) {
      setSelectedIds(new Set());
      return;
    }
    let list = students;
    if (students.length < total) {
      const seq = requestSeq.current;
      setLoadingMore(true);
      try {
        const all: StudentRow[] = [];
        for (let page = 1; page <= 100; page++) {
          const res = await getStudents({ ...listParams(), page: String(page), limit: String(MAX_LIMIT) });
          const batch: StudentRow[] = res.data?.students || [];
          all.push(...batch);
          if (batch.length < MAX_LIMIT) break;
        }
        if (seq !== requestSeq.current) return;
        list = all;
        setStudents(all);
        setTotal(all.length);
        pagesLoaded.current = Math.ceil(all.length / PAGE_SIZE);
      } catch (err) {
        toast({ title: "Couldn't load all students", description: err instanceof Error ? err.message : "Please try again.", variant: "destructive" });
        return;
      } finally {
        setLoadingMore(false);
      }
    }
    setSelectedIds(new Set(list.map(s => s.id)));
  };

  const selectedStudents = students.filter(s => selectedIds.has(s.id));

  const handleStudentAiToggle = async (student: Student, enabled: boolean) => {
    try {
      setAiToggleLoading((prev) => ({ ...prev, [student.id]: true }));
      await updateStudent(student.id, { ai_plan_enabled: enabled } as Partial<Student>);
      setStudents((prev) => prev.map((s) => s.id === student.id ? { ...s, ai_plan_enabled: enabled } : s));
      toast({
        title: "AI plan updated",
        description: `${student.name}: AI plan ${enabled ? "enabled" : "disabled"}.`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to update AI plan";
      toast({ title: "Update failed", description: message, variant: "destructive" });
    } finally {
      setAiToggleLoading((prev) => ({ ...prev, [student.id]: false }));
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6 page-enter">
        {/* Page Header */}
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div>
            <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight">Students</h1>
            <p className="text-muted-foreground text-sm">
              Manage student profiles, attendance, and academic performance.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {isSuperAdmin && (
              <InstituteSelector
                selectedInstituteId={selectedInstituteId}
                onSelectInstitute={handleInstituteSelect}
              />
            )}
            {canCreate && (!isSuperAdmin || selectedInstituteId) && (
              <>
                <StudentLoginHelp />
                {canBulk && <BulkImportDialog onSuccess={fetchData} />}
                <AddStudentDialog onSuccess={fetchData} />
              </>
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
              Please select an institute from the dropdown above to view and manage its students.
            </p>
          </div>
        )}

        {/* Filters */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search students..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10 rounded-xl border-border/50 focus-visible:ring-primary/30"
            />
          </div>
          <Select value={classFilter} onValueChange={setClassFilter}>
            <SelectTrigger className="w-[160px]">
              <SelectValue placeholder="All Classes" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Classes</SelectItem>
              {classes.map(c => (
                <SelectItem key={c.id} value={c.id}>{c.name} {c.section}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-[140px]">
              <SelectValue placeholder="All Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Status</SelectItem>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="inactive">Inactive</SelectItem>
              <SelectItem value="graduated">Graduated</SelectItem>
              <SelectItem value="transferred">Transferred</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Bulk Actions Bar */}
        {selectedStudents.length > 0 && canBulk && (
          <div className="flex items-center justify-between p-3 bg-primary/5 border border-primary/20 rounded-xl animate-in slide-in-from-top-2">
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium text-primary">
                {selectedStudents.length} student{selectedStudents.length > 1 ? 's' : ''} selected
              </span>
              <Button variant="outline" size="sm" onClick={() => setSelectedIds(new Set())}>
                Clear Selection
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => setPromoteOpen(true)}>
                Bulk Actions
              </Button>
            </div>
          </div>
        )}

        {/* Loading */}
        {loading && (
          <div className="flex items-center justify-center h-40 gap-3">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
            <p className="text-muted-foreground text-sm">Loading students...</p>
          </div>
        )}

        {/* Error */}
        {error && !loading && (
          <div className="flex flex-col items-center justify-center h-40 text-center gap-3">
            <AlertCircle className="h-8 w-8 text-destructive/60" />
            <p className="text-muted-foreground text-sm">{error}</p>
          </div>
        )}

        {/* Count + select all (bulk actions apply to every selected student, not only the loaded ones) */}
        {!loading && !error && students.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            {canBulk ? (
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <Checkbox
                  checked={allSelected}
                  disabled={loadingMore}
                  onCheckedChange={() => { void toggleAll(); }}
                  aria-label="Select all students"
                />
                Select all {total}
              </label>
            ) : <span />}
            <span>Showing {students.length} of {total} student{total === 1 ? '' : 's'}</span>
          </div>
        )}

        {/* Students Grid */}
        {!loading && !error && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {students.map((student, index) => (
              <Card
                key={student.id}
                className="overflow-hidden hover:shadow-card-hover transition-all duration-300 animate-scale-in"
                style={{ animationDelay: `${Math.min(index % PAGE_SIZE, 12) * 50}ms` }}
              >
                <CardContent className="p-6">
                  <div className="flex items-start justify-between mb-4">
                    <div className="flex items-center gap-3">
                      {canBulk && (
                        <Checkbox
                          checked={selectedIds.has(student.id)}
                          onCheckedChange={() => toggleSelection(student.id)}
                          aria-label={`Select ${student.name}`}
                        />
                      )}
                      <Avatar className="h-12 w-12 ring-2 ring-primary/10">
                        <AvatarImage src={student.avatar} />
                        <AvatarFallback className="bg-primary/10 text-primary font-semibold">
                          {student.name.split(' ').map(n => n[0]).join('')}
                        </AvatarFallback>
                      </Avatar>
                      <div>
                        <h3 className="font-semibold">{student.name}</h3>
                        <p className="text-sm text-muted-foreground">Roll: {student.roll_number}</p>
                      </div>
                    </div>
                    {/* Accounts staff get a read-only list: no edit or academic views */}
                    {!isAccountant && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-8 w-8">
                          <MoreVertical className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => setEditStudent(student)}>Edit Details</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setAttendanceStudent(student)}>View Attendance</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setReportsStudent(student)}>View Reports</DropdownMenuItem>
                        {isRole('institute_admin', 'super_admin') && (
                          <DropdownMenuItem onClick={() => handleLoginAccess(student)}>
                            {student.user_id ? 'Login & Password (reset)' : 'Login & Password (create)'}
                          </DropdownMenuItem>
                        )}
                        {isRole('institute_admin', 'super_admin') && (student.parent_id || student.parent_email) && (
                          <DropdownMenuItem onClick={() => handleLoginAccess(student, 'parent')}>
                            {student.parent_id ? 'Parent Login & Password (reset)' : 'Parent Login & Password (create)'}
                          </DropdownMenuItem>
                        )}
                        {isRole('institute_admin', 'super_admin') && (
                          <DropdownMenuItem onClick={() => setLinkParentStudent(student)}>
                            {student.parent_id ? 'Manage Parent Link' : 'Link Parent'}
                          </DropdownMenuItem>
                        )}
                        {isRole('institute_admin', 'super_admin') && (
                          <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => setDeleteTarget(student)}>
                            Delete Student
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    )}
                  </div>

                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      {student.class_name && (
                        <Badge variant="secondary">
                          {student.class_name}{student.class_section ? ` - ${student.class_section}` : ''}
                        </Badge>
                      )}
                      <Badge className={cn("capitalize", getStatusColor(student.status))}>
                        {student.status}
                      </Badge>
                    </div>

                      {canCreate && (
                        <div className="flex items-center justify-between rounded-lg border border-border/50 px-2.5 py-2">
                          <span className="text-xs font-medium text-muted-foreground">AI Plan Access</span>
                          <Switch
                            checked={student.ai_plan_enabled === true}
                            disabled={aiToggleLoading[student.id] === true}
                            onCheckedChange={(checked) => handleStudentAiToggle(student, checked)}
                          />
                        </div>
                      )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {!loading && !error && students.length < total && (
          <div className="flex justify-center">
            <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
              {loadingMore && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Load more ({total - students.length} more)
            </Button>
          </div>
        )}

        {!loading && !error && students.length === 0 && (
          <div className="text-center py-16">
            <div className="h-16 w-16 rounded-2xl bg-muted/50 flex items-center justify-center mx-auto mb-4">
              <GraduationCap className="h-8 w-8 text-muted-foreground/30" />
            </div>
            <p className="text-muted-foreground text-sm font-medium">No students found matching your criteria.</p>
          </div>
        )}
      </div>

      <BulkPromoteDialog
        open={promoteOpen}
        onOpenChange={setPromoteOpen}
        selectedStudents={selectedStudents}
        onSuccess={() => {
          setSelectedIds(new Set());
          fetchData();
        }}
      />

      {/* Student Action Dialogs */}
      {editStudent && (
        <EditStudentDialog
          student={editStudent}
          open={!!editStudent}
          onOpenChange={(open) => { if (!open) setEditStudent(null); }}
          onSuccess={fetchData}
        />
      )}
      {attendanceStudent && (
        <StudentAttendanceDialog
          student={attendanceStudent}
          open={!!attendanceStudent}
          onOpenChange={(open) => { if (!open) setAttendanceStudent(null); }}
        />
      )}
      {reportsStudent && (
        <StudentReportsDialog
          student={reportsStudent}
          open={!!reportsStudent}
          onOpenChange={(open) => { if (!open) setReportsStudent(null); }}
        />
      )}
      {linkParentStudent && (
        <LinkParentDialog
          student={linkParentStudent}
          open={!!linkParentStudent}
          onOpenChange={(open) => { if (!open) setLinkParentStudent(null); }}
          onSuccess={() => { setLinkParentStudent(null); fetchData(); }}
        />
      )}
      <CredentialsDialog open={!!credentials} onOpenChange={(o) => { if (!o) setCredentials(null); }} credentials={credentials} />
      <ConfirmDeleteDialog
        open={!!deleteTarget}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title={`Delete ${deleteTarget?.name ?? 'student'}?`}
        description="The student is removed from all lists and their login (and any linked parent's access to them) stops working. Fee and attendance history is kept."
        onConfirm={(password) => deleteStudent(deleteTarget!.id, password)}
        onDeleted={() => {
          setSelectedIds(prev => { const next = new Set(prev); if (deleteTarget) next.delete(deleteTarget.id); return next; });
          fetchData();
        }}
      />
    </DashboardLayout>
  );
}
