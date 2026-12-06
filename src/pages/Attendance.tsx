import { useState, useEffect, useCallback } from "react";
import { Calendar, Check, X, Clock, ChevronLeft, ChevronRight, Loader2, AlertCircle, Save, GraduationCap, CheckCircle2, XCircle, BookOpen, Target, Edit3, Book } from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getStudents, getClasses, markAttendance as markAttendanceApi, getAttendance, getAttendanceSummary, getAttendanceMonthly, getAttendanceSubjectWise, getMyStudentProfile, getSyllabus, updateSyllabusEntry, getTimetable, getSubjectsByClass, getHolidays, type Holiday } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { format } from "date-fns";
import { AttendanceCalendar } from "@/components/student/AttendanceCalendar";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import type { Student, Class as ClassType, AttendanceRecord, SyllabusEntry, TimetableEntry, Subject } from "@/types";

type AttendanceStatus = 'present' | 'absent' | 'late' | 'excused' | null;

/* ══════════════════════════════════════════════
   Student / Parent view — shows their own attendance
   ══════════════════════════════════════════════ */
function StudentAttendanceView() {
  const { isRole } = useAuth();
  const isParent = isRole('parent');
  const [summary, setSummary] = useState<{ total: number; present: number; absent: number; late: number; percentage: number } | null>(null);
  const [subjectStats, setSubjectStats] = useState<{ name: string; percentage: number; total: number; present: number }[]>([]);
  const [children, setChildren] = useState<Student[]>([]);
  const [studentId, setStudentId] = useState<string | undefined>(undefined);
  const [resolving, setResolving] = useState(true); // finding which student to show
  const [loading, setLoading] = useState(true);

  // 1. Work out the student: students use their own profile; parents (403 on /students/me/profile)
  //    use the students list, which the backend scopes to their children — all of them, not just the first.
  useEffect(() => {
    let cancelled = false;
    async function resolveStudent() {
      try {
        if (isParent) {
          const childRes = await getStudents({ limit: '100' });
          const list = childRes.success && childRes.data ? (childRes.data as { students: Student[] }).students || [] : [];
          if (cancelled) return;
          setChildren(list);
          setStudentId(prev => (prev && list.some(c => c.id === prev) ? prev : list[0]?.id));
        } else {
          const profileRes = await getMyStudentProfile();
          if (cancelled) return;
          if (profileRes.success && profileRes.data) {
            setStudentId((profileRes.data as { student: { id: string; class_id?: string } }).student?.id);
          }
        }
      } catch {
        // Fall through: the page shows the "no records" state
      } finally {
        if (!cancelled) setResolving(false);
      }
    }
    resolveStudent();
    return () => { cancelled = true; };
  }, [isParent]);

  // 2. Load the summary + subject-wise chart for the chosen student (re-runs when a parent switches child)
  useEffect(() => {
    if (resolving) return;
    let cancelled = false;
    async function load(sid: string) {
      setLoading(true);
      setSummary(null);
      setSubjectStats([]);
      try {
        const [summaryRes, subRes] = await Promise.allSettled([
          getAttendanceSummary({ student_id: sid }),
          getAttendanceSubjectWise({ student_id: sid }),
        ]);
        if (cancelled) return;

        if (summaryRes.status === 'fulfilled' && summaryRes.value.success && summaryRes.value.data) {
          const rows = (summaryRes.value.data as {
            summary: Array<{
              total_days: number | string;
              present_days: number | string;
              absent_days: number | string;
              late_days: number | string;
              attendance_percentage: number | string;
            }>
          }).summary;
          if (rows && rows.length > 0) {
            const row = rows[0];
            setSummary({
              total: Number(row.total_days) || 0,
              present: Number(row.present_days) || 0,
              absent: Number(row.absent_days) || 0,
              late: Number(row.late_days) || 0,
              percentage: Number(row.attendance_percentage) || 0,
            });
          }
        }

        if (subRes.status === 'fulfilled' && subRes.value.success && subRes.value.data) {
          const dataList = (subRes.value.data as { subjectWise: { subject_name: string; percentage: string | number; total_classes: string | number; present: string | number }[] }).subjectWise || [];
          setSubjectStats(dataList.map(d => ({
            name: String(d.subject_name),
            percentage: Number(d.percentage) || 0,
            total: Number(d.total_classes) || 0,
            present: Number(d.present) || 0
          })));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    if (studentId) load(studentId);
    else setLoading(false);
    return () => { cancelled = true; };
  }, [studentId, resolving]);

  const selectedChild = children.find(c => c.id === studentId);
  const total = summary?.total || 0;
  const present = summary?.present || 0;
  const absent = summary?.absent || 0;
  const late = summary?.late || 0;
  const attended = present + late; // late counts as attended
  const percentage = summary?.percentage || 0;
  const busy = resolving || loading;

  return (
    <DashboardLayout>
      <div className="space-y-6 page-enter">
        {/* Page Header */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight">
              {isParent ? (selectedChild ? `${selectedChild.name}'s Attendance` : "Child's Attendance") : 'My Attendance'}
            </h1>
            <p className="text-muted-foreground text-sm">
              {isParent ? "View your child's attendance records and calendar." : 'View your attendance records and calendar.'}
            </p>
          </div>
          {isParent && children.length > 1 && (
            <Select value={studentId} onValueChange={setStudentId}>
              <SelectTrigger className="w-full sm:w-[240px]" aria-label="Choose child">
                <SelectValue placeholder="Choose child" />
              </SelectTrigger>
              <SelectContent>
                {children.map(c => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}{c.class_name ? ` (${c.class_name}${c.section ? ` ${c.section}` : ''})` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {/* Loading */}
        {busy && (
          <div className="flex items-center justify-center h-40 gap-3">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
            <p className="text-muted-foreground text-sm">Loading attendance...</p>
          </div>
        )}

        {/* Parent with no linked children */}
        {!busy && isParent && children.length === 0 && (
          <Card className="border-dashed">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              No children are linked to your account yet. Please contact the institute office.
            </CardContent>
          </Card>
        )}

        {/* Nothing recorded yet */}
        {!busy && studentId && summary && total === 0 && (
          <Card className="border-dashed">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              No attendance records yet.
            </CardContent>
          </Card>
        )}

        {/* Summary Stats */}
        {!busy && summary && total > 0 && (
          <>
            {/* Attendance Percentage Hero */}
            <Card className="shadow-xl border border-white/20 bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl overflow-hidden animate-scale-in">
              <CardContent className="p-8">
                <div className="flex flex-col md:flex-row items-center gap-10">
                  <div className="relative flex items-center justify-center scale-110">
                    <svg width={120} height={120} className="transform -rotate-90 drop-shadow-lg">
                      <circle cx={60} cy={60} r={50} fill="none" stroke="currentColor" strokeWidth={10} className="text-muted/30" />
                      <circle
                        cx={60} cy={60} r={50} fill="none"
                        stroke="currentColor" strokeWidth={10}
                        strokeDasharray={2 * Math.PI * 50}
                        strokeDashoffset={2 * Math.PI * 50 - (Math.min(percentage, 100) / 100) * 2 * Math.PI * 50}
                        strokeLinecap="round"
                        className={`${percentage >= 90 ? 'text-emerald-500' : percentage >= 75 ? 'text-amber-500' : 'text-red-500'} transition-all duration-1000 ease-out`}
                      />
                    </svg>
                    <div className="absolute flex flex-col items-center justify-center">
                      <span className={`text-3xl font-black tracking-tighter ${percentage >= 90 ? 'text-emerald-600 dark:text-emerald-400' : percentage >= 75 ? 'text-amber-600 dark:text-amber-400' : 'text-red-500 dark:text-red-400'}`}>
                        {percentage}%
                      </span>
                    </div>
                  </div>
                  <div className="flex-1 space-y-5 w-full">
                    <div>
                      <h3 className="text-2xl font-bold bg-gradient-to-r from-primary to-blue-600 bg-clip-text text-transparent">Overall Attendance</h3>
                      <p className="text-sm text-muted-foreground mt-1">{total} classes recorded (each period counts once)</p>
                    </div>
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-sm">
                          <span className="text-muted-foreground font-medium">Attended{late > 0 ? ` (incl. ${late} late)` : ''}</span>
                          <span className="font-bold text-emerald-600 dark:text-emerald-400">{attended} classes</span>
                        </div>
                        <Progress value={total > 0 ? (attended / total) * 100 : 0} className="h-2.5 bg-emerald-500/10 [&>div]:bg-gradient-to-r [&>div]:from-emerald-400 [&>div]:to-emerald-600" />
                      </div>
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-sm">
                          <span className="text-muted-foreground font-medium">Absent</span>
                          <span className="font-bold text-red-500 dark:text-red-400">{absent} classes</span>
                        </div>
                        <Progress value={total > 0 ? (absent / total) * 100 : 0} className="h-2.5 bg-red-500/10 [&>div]:bg-gradient-to-r [&>div]:from-red-400 [&>div]:to-red-600" />
                      </div>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Subject-Wise Performance Chart */}
            {subjectStats.length > 0 && (
              <Card className="shadow-lg border-white/20 bg-white/40 dark:bg-zinc-900/40 backdrop-blur-md animate-fade-in-up hover:shadow-xl transition-shadow duration-300">
                <CardHeader>
                  <CardTitle className="text-xl font-semibold">Subject-Wise Performance</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="h-[300px] w-full mt-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={subjectStats} margin={{ top: 20, right: 20, left: -20, bottom: 0 }}>
                        <XAxis dataKey="name" fontSize={13} tickLine={false} axisLine={false} dy={10} fontWeight={500} />
                        <YAxis fontSize={12} tickLine={false} axisLine={false} tickFormatter={(v) => `${v}%`} domain={[0, 100]} />
                        <Tooltip
                          cursor={{ fill: 'rgba(0,0,0,0.05)' }}
                          content={({ active, payload }) => {
                            if (active && payload && payload.length) {
                              const data = payload[0].payload;
                              return (
                                <div className="bg-background/95 border border-border/50 p-4 rounded-xl shadow-2xl backdrop-blur-md">
                                  <p className="font-bold text-base">{data.name}</p>
                                  <div className="mt-2 space-y-1">
                                    <p className="text-sm font-medium">Attendance: <span className={cn(
                                      "font-bold",
                                      data.percentage >= 75 ? "text-emerald-500" : data.percentage >= 60 ? "text-amber-500" : "text-red-500"
                                    )}>{data.percentage}%</span></p>
                                    <p className="text-xs text-muted-foreground">{data.present} of {data.total} classes attended</p>
                                  </div>
                                </div>
                              );
                            }
                            return null;
                          }}
                        />
                        <Bar dataKey="percentage" radius={[6, 6, 0, 0]} maxBarSize={60}>
                          {subjectStats.map((entry, index) => (
                            <Cell
                              key={`cell-${index}`}
                              fill={entry.percentage >= 75 ? "hsl(var(--primary))" : entry.percentage >= 60 ? "#f59e0b" : "#ef4444"}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Stat Cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 animate-fade-in-up" style={{ animationDelay: '100ms' }}>
              <Card className="shadow-lg border-white/20 bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl hover:-translate-y-1 transition-transform duration-300">
                <CardContent className="p-5 flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-emerald-500/10 flex items-center justify-center">
                    <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
                  </div>
                  <div>
                    <p className="text-2xl font-black text-emerald-600 dark:text-emerald-400">{present}</p>
                    <p className="text-sm font-medium text-muted-foreground">Present</p>
                  </div>
                </CardContent>
              </Card>
              <Card className="shadow-lg border-white/20 bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl hover:-translate-y-1 transition-transform duration-300">
                <CardContent className="p-5 flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-red-500/10 flex items-center justify-center">
                    <XCircle className="h-6 w-6 text-red-500 dark:text-red-400" />
                  </div>
                  <div>
                    <p className="text-2xl font-black text-red-500 dark:text-red-400">{absent}</p>
                    <p className="text-sm font-medium text-muted-foreground">Absent</p>
                  </div>
                </CardContent>
              </Card>
              <Card className="shadow-lg border-white/20 bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl hover:-translate-y-1 transition-transform duration-300">
                <CardContent className="p-5 flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-amber-500/10 flex items-center justify-center">
                    <Clock className="h-6 w-6 text-amber-500 dark:text-amber-400" />
                  </div>
                  <div>
                    <p className="text-2xl font-black text-amber-500 dark:text-amber-400">{late}</p>
                    <p className="text-sm font-medium text-muted-foreground">Late</p>
                  </div>
                </CardContent>
              </Card>
              <Card className="shadow-lg border-white/20 bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl hover:-translate-y-1 transition-transform duration-300">
                <CardContent className="p-5 flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-primary/10 flex items-center justify-center">
                    <GraduationCap className="h-6 w-6 text-primary" />
                  </div>
                  <div>
                    <p className="text-xl font-bold text-primary">{total}</p>
                    <p className="text-xs text-muted-foreground">Total Classes</p>
                  </div>
                </CardContent>
              </Card>
            </div>
          </>
        )}

        {/* Attendance Calendar — backend auto-scopes for student role; parents pass the chosen child */}
        {(!isParent || studentId) && <AttendanceCalendar studentId={studentId} />}
      </div>
    </DashboardLayout>
  );
}

/* ══════════════════════════════════════════════
   Admin / Teacher view — mark & manage attendance
   ══════════════════════════════════════════════ */
function AdminAttendanceView() {
  const { isRole } = useAuth();
  const [currentDate, setCurrentDate] = useState(new Date());
  const [currentMonth, setCurrentMonth] = useState(new Date());

  // Timetable State
  const [periods, setPeriods] = useState<TimetableEntry[]>([]);
  const [loadingPeriods, setLoadingPeriods] = useState(true);

  // Marking View State
  const [selectedPeriod, setSelectedPeriod] = useState<TimetableEntry | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  const [attendance, setAttendance] = useState<Record<string, 'present' | 'absent' | 'late' | 'excused' | null>>({});
  const [syllabusList, setSyllabusList] = useState<SyllabusEntry[]>([]);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCalendar, setShowCalendar] = useState(true);

  // Monthly Data for Calendar Highlights (per-date, per-class totals — not every record)
  const [monthlyTimetable, setMonthlyTimetable] = useState<TimetableEntry[]>([]);
  const [monthlyDays, setMonthlyDays] = useState<{ date: string; class_id: string; total: number; absent: number }[]>([]);
  const [monthHolidays, setMonthHolidays] = useState<Holiday[]>([]);
  // Holiday on the selected date (may be outside the month shown in the calendar)
  const [dateHoliday, setDateHoliday] = useState<Holiday | null>(null);

  // Fallback when the day has no timetable periods: the teacher's classes, marked as "General"
  const [fallbackClasses, setFallbackClasses] = useState<ClassType[] | null>(null);

  const canMark = isRole('super_admin', 'institute_admin', 'faculty');
  const dateStr = format(currentDate, 'yyyy-MM-dd'); // local (IST) date, not UTC
  const todayStr = format(new Date(), 'yyyy-MM-dd');
  const isFutureDate = dateStr > todayStr;
  // Attendance can't be marked for future dates or holidays (the server enforces this too)
  const markBlockedReason = isFutureDate
    ? "Attendance can't be marked for a future date."
    : dateHoliday
      ? `${dateHoliday.name} is a holiday, so attendance can't be marked.`
      : null;

  // 1. Fetch Schedule (and any holiday) for the Selected Date
  const fetchPeriodsForDate = useCallback(async (date: Date) => {
    setLoadingPeriods(true);
    const day = format(date, 'yyyy-MM-dd');
    const dayNum = String((date.getDay() + 6) % 7); // JS 0=Sunday -> schema 0=Monday
    const [ttRes, holRes] = await Promise.allSettled([
      getTimetable({ day: dayNum }),
      getHolidays({ from_date: day, to_date: day }),
    ]);
    if (ttRes.status === 'fulfilled' && ttRes.value.success && ttRes.value.data) {
      setPeriods((ttRes.value.data as { timetable: TimetableEntry[] }).timetable || []);
    } else {
      setPeriods([]);
      if (ttRes.status === 'rejected') toast.error("Failed to load schedule for this date");
    }
    const hol = holRes.status === 'fulfilled' && holRes.value.success ? holRes.value.data?.holidays?.[0] : undefined;
    setDateHoliday(hol && String(hol.date).slice(0, 10) === day ? hol : null);
    setLoadingPeriods(false);
  }, []);

  useEffect(() => {
    fetchPeriodsForDate(currentDate);
  }, [currentDate, fetchPeriodsForDate]);

  // No periods that day → load the classes this user can mark (scoped to the teacher by the server), once
  useEffect(() => {
    if (!canMark || loadingPeriods || periods.length > 0 || fallbackClasses !== null) return;
    getClasses()
      .then(res => setFallbackClasses(res.success && res.data ? (res.data as { classes: ClassType[] }).classes || [] : []))
      .catch(() => setFallbackClasses([]));
  }, [canMark, loadingPeriods, periods.length, fallbackClasses]);

  // Fetch Monthly Data for Calendar Highlighting
  useEffect(() => {
    async function loadMonthlyData() {
      const y = currentMonth.getFullYear().toString();
      const m = (currentMonth.getMonth() + 1).toString();
      const [ttRes, attRes, holRes] = await Promise.allSettled([
        getTimetable(), // fetches all classes for this teacher
        getAttendanceMonthly({ year: y, month: m, group: 'day' }),
        getHolidays({ year: y, month: m }),
      ]);
      if (ttRes.status === 'fulfilled' && ttRes.value.success && ttRes.value.data) {
        setMonthlyTimetable((ttRes.value.data as { timetable: TimetableEntry[] }).timetable || []);
      }
      if (attRes.status === 'fulfilled' && attRes.value.success && attRes.value.data) {
        setMonthlyDays((attRes.value.data as unknown as { days?: { date: string; class_id: string; total: number; absent: number }[] }).days || []);
      } else {
        setMonthlyDays([]);
      }
      setMonthHolidays(holRes.status === 'fulfilled' && holRes.value.success ? holRes.value.data?.holidays || [] : []);
    }
    if (canMark) {
      loadMonthlyData();
    }
  }, [currentMonth, canMark]);

  // 2. Fetch Details when a Period is Selected
  useEffect(() => {
    let cancelled = false;
    async function loadDetails() {
      // Always start from a clean roster so the previous period's marks can never be saved into this one
      setStudents([]);
      setAttendance({});
      setSyllabusList([]);
      setError(null);
      if (!selectedPeriod) return;
      try {
        setLoadingDetails(true);

        // "General" (no subject) must only pre-fill from the general register, not from a subject's
        const params: Record<string, string> = {
          class_id: selectedPeriod.class_id,
          date: dateStr,
          subject_id: selectedPeriod.subject_id || 'general',
          limit: '1000',
        };

        const [studentRes, attRes, syllabusRes] = await Promise.all([
          getStudents({ class_id: selectedPeriod.class_id, status: 'active', limit: '1000' }),
          getAttendance(params),
          getSyllabus({ class_id: selectedPeriod.class_id })
        ]);
        if (cancelled) return;

        if (studentRes.success && studentRes.data) {
          setStudents((studentRes.data as { students: Student[] }).students || []);
        }

        const existing: Record<string, 'present' | 'absent' | 'late' | 'excused' | null> = {};
        if (attRes.success && attRes.data) {
          const records = (attRes.data as { records: AttendanceRecord[] }).records || [];
          records.forEach(r => {
            existing[r.student_id] = r.status as 'present' | 'absent' | 'late' | 'excused';
          });
        }
        setAttendance(existing);

        if (syllabusRes.success && syllabusRes.data) {
          const allSyllabus = (syllabusRes.data as { syllabus: SyllabusEntry[] }).syllabus || [];
          setSyllabusList(selectedPeriod.subject_id ? allSyllabus.filter(s => s.subject_id === selectedPeriod.subject_id) : allSyllabus);
        }
      } catch (err) {
        if (cancelled) return;
        setStudents([]);
        setAttendance({});
        setSyllabusList([]);
        setError(err instanceof Error ? err.message : "Failed to load details");
      } finally {
        if (!cancelled) setLoadingDetails(false);
      }
    }
    loadDetails();
    return () => { cancelled = true; };
  }, [selectedPeriod, dateStr]);

  // Calendar Helpers
  const formatDate = (date: Date) => date.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
  const getDaysInMonth = (date: Date) => new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  const getFirstDayOfMonth = (date: Date) => new Date(date.getFullYear(), date.getMonth(), 1).getDay();
  const handlePrevMonth = () => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1));
  const handleNextMonth = () => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1));
  const handleCalendarDateClick = (day: number) => {
    const newDate = new Date(currentMonth.getFullYear(), currentMonth.getMonth(), day);
    setCurrentDate(newDate);
    setSelectedPeriod(null); // Return to list view
  };
  const hhmm = (t?: string | null) => (t ? t.slice(0, 5) : '');

  // Open the register for a class with no timetable period that day ("General", no subject)
  const openGeneralRegister = (cls: ClassType) => {
    setSelectedPeriod({
      id: `general-${cls.id}`,
      class_id: cls.id,
      class_name: cls.name,
      section: cls.section,
      day_of_week: (currentDate.getDay() + 6) % 7,
      period_number: 0,
      start_time: '',
      end_time: '',
    });
  };

  // Marking Actions
  const handleMarkAll = (status: 'present' | 'absent') => {
    const updated: Record<string, 'present' | 'absent' | 'late' | 'excused' | null> = {};
    students.forEach(s => { updated[s.id] = status; });
    setAttendance(updated);
  };

  const toggleAttendance = (studentId: string, status: 'present' | 'absent' | 'late' | 'excused') => {
    setAttendance(prev => ({
      ...prev,
      [studentId]: prev[studentId] === status ? null : status,
    }));
  };

  const handleSave = async () => {
    if (!selectedPeriod || loadingDetails || error) return;
    if (markBlockedReason) {
      toast.error(markBlockedReason);
      return;
    }
    // Only students on the roster currently shown for this period
    const rosterIds = new Set(students.map(s => s.id));
    const records = Object.entries(attendance)
      .filter(([student_id, status]) => status !== null && rosterIds.has(student_id))
      .map(([student_id, status]) => ({ student_id, status: status as string }));

    if (records.length === 0) {
      toast.warning("Mark at least one student before saving.");
      return;
    }

    try {
      setSaving(true);
      const payload: Parameters<typeof markAttendanceApi>[0] = { records, class_id: selectedPeriod.class_id, date: dateStr };
      if (selectedPeriod.subject_id) payload.subject_id = selectedPeriod.subject_id;

      const res = await markAttendanceApi(payload);
      if (res.success) toast.success(`Attendance saved for ${records.length} students.`);
      else toast.error((res as { message?: string }).message || "Failed to save attendance.");
    } catch (err) {
      // Show the server's reason (permission, holiday, wrong class…) instead of a generic message
      toast.error(err instanceof Error && err.message ? err.message : "Failed to save attendance.");
    } finally {
      setSaving(false);
    }
  };

  const toggleTopicCompletion = async (topic: SyllabusEntry) => {
    const newStatus = topic.status === 'completed' ? 'not_started' : 'completed';
    const newPct = newStatus === 'completed' ? 100 : 0;

    setSyllabusList(prev => prev.map(t => t.id === topic.id ? { ...t, status: newStatus, completion_percentage: newPct } : t));

    try {
      const res = await updateSyllabusEntry(topic.id, { completion_percentage: newPct, status: newStatus });
      if (res.success) {
        toast.success(`Marked "${topic.topic_name}" as ${newStatus === 'completed' ? 'Done' : 'Pending'}`);
      } else {
        throw new Error();
      }
    } catch {
      toast.error("Failed to update topic");
      setSyllabusList(prev => prev.map(t => t.id === topic.id ? topic : t));
    }
  };

  // Helper properties
  const isToday = (date: Date) => {
    const today = new Date();
    return date.getDate() === today.getDate() && date.getMonth() === today.getMonth() && date.getFullYear() === today.getFullYear();
  };

  const pad2 = (n: number) => n.toString().padStart(2, '0');
  const monthDayStr = (day: number) => `${currentMonth.getFullYear()}-${pad2(currentMonth.getMonth() + 1)}-${pad2(day)}`;
  const holidayOnDay = (day: number | null) =>
    day ? monthHolidays.find(h => String(h.date).slice(0, 10) === monthDayStr(day)) : undefined;

  const getDayStatus = (day: number | null): 'mass_bunk' | 'scheduled' | null => {
    if (!day) return null;
    const dateObj = new Date(currentMonth.getFullYear(), currentMonth.getMonth(), day);
    const dayOfWeek = (dateObj.getDay() + 6) % 7; // JS 0=Sunday -> schema 0=Monday

    // Find all classes scheduled for this day of the week
    const scheduledClasses = monthlyTimetable.filter(t => Number(t.day_of_week) === dayOfWeek);
    if (scheduledClasses.length === 0) return null;

    // Check for mass bunk: every record for the scheduled classes that day is 'absent'
    const dateStrLocal = monthDayStr(day);
    const scheduledClassIds = scheduledClasses.map(t => t.class_id);

    const dayRows = monthlyDays.filter(r =>
      String(r.date).startsWith(dateStrLocal) &&
      scheduledClassIds.includes(r.class_id)
    );
    const total = dayRows.reduce((s, r) => s + Number(r.total), 0);
    const absent = dayRows.reduce((s, r) => s + Number(r.absent), 0);

    if (total > 0 && absent === total) {
      return 'mass_bunk';
    }
    return 'scheduled';
  };

  const isCurrentRunningPeriod = (period: TimetableEntry) => {
    if (!isToday(currentDate)) return false;
    if (!period.start_time || !period.end_time) return false;

    const now = new Date();
    const currentMins = now.getHours() * 60 + now.getMinutes();
    const [startH, startM] = period.start_time.split(':').map(Number);
    const [endH, endM] = period.end_time.split(':').map(Number);
    return currentMins >= (startH * 60 + startM) && currentMins <= (endH * 60 + endM);
  };

  const getStatusColor = (status: 'present' | 'absent' | 'late' | 'excused' | null) => {
    switch (status) {
      case 'present': return 'bg-emerald-500 text-white border-emerald-500';
      case 'absent': return 'bg-red-500 text-white border-red-500';
      case 'late': return 'bg-amber-500 text-white border-amber-500';
      case 'excused': return 'bg-blue-500 text-white border-blue-500';
      default: return 'bg-white dark:bg-zinc-900 border-gray-200 dark:border-zinc-800 text-muted-foreground';
    }
  };

  const stats = {
    present: Object.values(attendance).filter(s => s === 'present').length,
    absent: Object.values(attendance).filter(s => s === 'absent').length,
    late: Object.values(attendance).filter(s => s === 'late').length,
  };
  const markedCount = students.filter(s => attendance[s.id]).length;
  // Mark All / Save only for a roster that finished loading without error, on a markable date
  const showRosterActions = !loadingDetails && !error && students.length > 0;
  const saveDisabled = saving || loadingDetails || !!error || !!markBlockedReason || markedCount === 0;

  const daysInMonth = getDaysInMonth(currentMonth);
  const calendarDays = [...Array(getFirstDayOfMonth(currentMonth)).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];

  return (
    <DashboardLayout>
      <div className="space-y-6 page-enter">
        {/* Page Header */}
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Attendance Management</h1>
            <p className="text-muted-foreground text-sm mt-1">Select a date to view classes and mark student attendance</p>
          </div>
          <div className="flex items-center">
            <Button variant="outline" size="sm" onClick={() => setShowCalendar(!showCalendar)} className="gap-2">
              <Calendar className="h-4 w-4" />
              {showCalendar ? "Hide Calendar" : "Show Calendar"}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left Column: Calendar (Span 4) */}
          <div className={cn("transition-all duration-300", showCalendar ? "lg:col-span-4 block" : "hidden")}>
            <div className="space-y-6">
              <Card className="shadow-lg border-blue-200 dark:border-blue-800 bg-gradient-to-br from-blue-50 to-indigo-50 dark:from-blue-950 dark:to-indigo-950">
                <CardHeader className="pb-3">
                  <div className="flex items-center justify-between">
                    <CardTitle className="text-lg">Calendar</CardTitle>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="icon" onClick={handlePrevMonth} className="h-8 w-8">
                        <ChevronLeft className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={handleNextMonth} className="h-8 w-8">
                        <ChevronRight className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                  <p className="text-sm font-semibold text-center mt-2">{currentMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</p>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-7 gap-1 mb-2">
                    {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
                      <div key={day} className="text-center text-xs font-bold text-muted-foreground h-8 flex items-center justify-center">{day}</div>
                    ))}
                  </div>
                  <div className="grid grid-cols-7 gap-1">
                    {calendarDays.map((day, idx) => {
                      const isSelected = day && currentDate.getDate() === day && currentDate.getMonth() === currentMonth.getMonth() && currentDate.getFullYear() === currentMonth.getFullYear();
                      const isTdy = day && isToday(new Date(currentMonth.getFullYear(), currentMonth.getMonth(), day));
                      const holiday = holidayOnDay(day);
                      const isFutureDay = !!day && monthDayStr(day) > todayStr;
                      // Holidays and future days get no scheduled/mass-bunk colouring: nothing can be marked there
                      const status = holiday || isFutureDay ? null : getDayStatus(day);

                      return (
                        <button
                          key={idx}
                          onClick={() => day && handleCalendarDateClick(day)}
                          disabled={!day}
                          className={cn(
                            "h-10 w-full text-xs font-semibold rounded-lg transition-all relative overflow-hidden flex items-center justify-center",
                            !day && "invisible",
                            day && "hover:bg-blue-200 dark:hover:bg-blue-800 cursor-pointer",
                            day && !isTdy && !isSelected && status === null && !holiday && "bg-white dark:bg-zinc-900 border border-transparent",
                            isFutureDay && !isSelected && "text-muted-foreground/50",
                            isTdy && !isSelected && "border-2 border-primary font-bold bg-white dark:bg-zinc-900",
                            isSelected && "bg-primary text-white shadow-lg scale-105 z-10",
                            !isSelected && holiday && "bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 border border-blue-200 dark:border-blue-800",
                            !isSelected && status === 'scheduled' && "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800",
                            !isSelected && status === 'mass_bunk' && "bg-red-50 text-red-700 dark:bg-red-900/50 dark:text-red-300 border border-red-200 dark:border-red-800"
                          )}
                          title={holiday ? `Holiday: ${holiday.name}` : isFutureDay ? 'Future date' : status === 'mass_bunk' ? 'Mass Bunk (All Absent)' : status === 'scheduled' ? 'Classes Scheduled' : ''}
                        >
                          <span className="relative z-10">{day}</span>
                          {status === 'scheduled' && !isSelected && (
                            <div className="absolute bottom-1 left-1/2 -translate-x-1/2 h-1 w-1 rounded-full bg-emerald-500" />
                          )}
                          {status === 'mass_bunk' && !isSelected && (
                            <div className="absolute bottom-1 left-1/2 -translate-x-1/2 h-1 w-1 rounded-full bg-red-500" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </CardContent>
              </Card>

              {!selectedPeriod && (
                <Card className="shadow-md border-purple-200 dark:border-purple-800 bg-gradient-to-br from-purple-50 to-pink-50 dark:from-purple-950 dark:to-pink-950 animate-fade-in-up">
                  <CardContent className="p-5 flex items-center gap-4">
                    <div className="h-12 w-12 rounded-2xl bg-purple-500/20 flex items-center justify-center">
                      <Calendar className="h-6 w-6 text-purple-600 dark:text-purple-400" />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-purple-600 dark:text-purple-400">Selected Date</p>
                      <p className="text-xl font-black">{formatDate(currentDate)}</p>
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>
          </div>

          {/* Right Column: Schedule List OR Marking View */}
          <div className={cn("transition-all duration-300", showCalendar ? "lg:col-span-8" : "lg:col-span-12")}>
            {!selectedPeriod ? (
              /* =======================
                 CLASS PERIODS LIST VIEW 
                 ======================= */
              <div className="space-y-4 animate-fade-in-up">
                <h2 className="text-xl font-bold flex items-center gap-2">
                  <Clock className="h-5 w-5 text-primary" />
                  Scheduled Classes
                </h2>

                {markBlockedReason && !loadingPeriods && (
                  <div className="flex items-center gap-3 p-4 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-sm text-blue-800 dark:text-blue-200">
                    <AlertCircle className="h-5 w-5 shrink-0" />
                    <span>{markBlockedReason}</span>
                  </div>
                )}

                {loadingPeriods ? (
                  <div className="flex items-center justify-center h-40 gap-3">
                    <Loader2 className="h-6 w-6 animate-spin text-primary" />
                    <p className="text-muted-foreground text-sm">Loading schedule...</p>
                  </div>
                ) : periods.length === 0 ? (
                  canMark && fallbackClasses && fallbackClasses.length > 0 ? (
                    /* No timetable for this day: mark any of your classes as a "General" register */
                    <div className="space-y-3">
                      <p className="text-sm text-muted-foreground">
                        No periods are set in the timetable for this day. You can still take a general register for your classes.
                      </p>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {fallbackClasses.map(cls => (
                          <Card key={cls.id} className="border-2 border-transparent hover:border-primary/50 transition-all">
                            <CardContent className="p-5 flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <h3 className="text-xl font-black truncate">{cls.name} {cls.section}</h3>
                                <p className="text-sm text-muted-foreground">
                                  {cls.student_count != null ? `${cls.student_count} students` : 'General register'}
                                </p>
                              </div>
                              <Button
                                size="sm"
                                className="rounded-full px-4 shrink-0"
                                disabled={!!markBlockedReason}
                                onClick={() => openGeneralRegister(cls)}
                              >
                                Mark (General)
                                <ChevronRight className="h-4 w-4 ml-1" />
                              </Button>
                            </CardContent>
                          </Card>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-16 rounded-xl bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 border-dashed">
                      <Calendar className="h-12 w-12 text-muted-foreground mx-auto mb-3 opacity-50" />
                      <p className="text-lg font-semibold text-muted-foreground">No classes scheduled</p>
                      <p className="text-sm text-muted-foreground mt-1">
                        {canMark && fallbackClasses === null ? 'Loading your classes…' : 'Select a different date from the calendar'}
                      </p>
                    </div>
                  )
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {periods.map((period, index) => {
                      const isRunning = isCurrentRunningPeriod(period);

                      return (
                        <Card
                          key={period.id}
                          className={cn(
                            "group transition-all duration-300 border-2",
                            markBlockedReason ? "opacity-70 cursor-default" : "cursor-pointer hover:shadow-xl",
                            isRunning
                              ? "border-primary shadow-primary/20 bg-primary/5 scale-[1.02]"
                              : "border-transparent hover:border-primary/50"
                          )}
                          onClick={() => { if (!markBlockedReason) setSelectedPeriod(period); }}
                          style={{ animationDelay: `${index * 50}ms` }}
                        >
                          <CardContent className="p-5">
                            <div className="flex justify-between items-start mb-4">
                              <span className={cn(
                                "text-xs font-bold px-3 py-1 rounded-full",
                                isRunning ? "bg-primary text-white animate-pulse" : "bg-primary/10 text-primary"
                              )}>
                                {isRunning ? "Running Now" : `Period ${period.period_number}`}
                              </span>
                              <span className="text-sm font-semibold text-muted-foreground flex items-center gap-1">
                                <Clock className="h-3.5 w-3.5" />
                                {hhmm(period.start_time)} - {hhmm(period.end_time)}
                              </span>
                            </div>

                            <h3 className="text-2xl font-black mb-1">{period.class_name} {period.section}</h3>
                            <p className="text-muted-foreground font-medium flex items-center gap-2">
                              <Book className="h-4 w-4" />
                              {period.subject_name || 'General'}
                            </p>

                            <div className="mt-6 flex items-center justify-between">
                              <p className="text-sm text-muted-foreground flex items-center gap-1.5">
                                <Target className="h-4 w-4 opacity-70" />
                                Room: {period.room || 'N/A'}
                              </p>
                              <Button size="sm" disabled={!!markBlockedReason} className={cn("rounded-full px-6 transition-all", isRunning && "px-8 shadow-lg shadow-primary/30")}>
                                Mark
                                <ChevronRight className="h-4 w-4 ml-1" />
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              /* =======================
                 MARKING VIEW 
                 ======================= */
              <div className="space-y-6 animate-slide-in-right">
                {/* Header Card */}
                <Card className="shadow-lg border-primary/20 bg-gradient-to-r from-primary/10 via-background to-primary/5 overflow-hidden relative">
                  <div className="absolute top-0 left-0 w-1 h-full bg-primary" />
                  <CardHeader className="pb-4">
                    <div className="flex items-center justify-between mb-2">
                      <Button variant="ghost" size="sm" onClick={() => setSelectedPeriod(null)} className="gap-2 -ml-2 text-muted-foreground hover:text-foreground">
                        <ChevronLeft className="h-4 w-4" /> Back to Schedule
                      </Button>
                      <span className="text-sm font-bold bg-primary/10 text-primary px-3 py-1 rounded-full">
                        {formatDate(currentDate)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <CardTitle className="text-2xl font-black">
                          {selectedPeriod.class_name} {selectedPeriod.section}
                        </CardTitle>
                        <p className="text-muted-foreground font-medium mt-1 flex items-center gap-2">
                          <Book className="h-4 w-4" />
                          {selectedPeriod.subject_name || 'General Class'}
                          {selectedPeriod.start_time && (
                            <>
                              <span className="mx-2 opacity-50">•</span>
                              <Clock className="h-4 w-4" />
                              {hhmm(selectedPeriod.start_time)} - {hhmm(selectedPeriod.end_time)}
                            </>
                          )}
                        </p>
                      </div>

                      {isCurrentRunningPeriod(selectedPeriod) && (
                        <div className="hidden sm:flex items-center gap-2 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl border border-emerald-500/20">
                          <div className="h-2 w-2 rounded-full bg-emerald-500 animate-ping absolute" />
                          <div className="h-2 w-2 rounded-full bg-emerald-500 relative" />
                          <span className="text-sm font-bold uppercase tracking-wider">Live Class</span>
                        </div>
                      )}
                    </div>
                  </CardHeader>
                </Card>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                  {/* Stats & Topics Sidebar */}
                  <div className="lg:col-span-1 space-y-6">
                    {/* Real-time Stats */}
                    <Card className="shadow-lg border-white/10">
                      <CardHeader className="pb-3">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Snapshot</CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-4">
                        <div className="flex justify-between items-center">
                          <div className="flex items-center gap-2"><div className="h-3 w-3 rounded-full bg-emerald-500" /> <span className="text-sm font-medium">Present</span></div>
                          <span className="font-bold text-emerald-600 dark:text-emerald-400">{stats.present}</span>
                        </div>
                        <div className="flex justify-between items-center">
                          <div className="flex items-center gap-2"><div className="h-3 w-3 rounded-full bg-red-500" /> <span className="text-sm font-medium">Absent</span></div>
                          <span className="font-bold text-red-500 dark:text-red-400">{stats.absent}</span>
                        </div>
                        <div className="flex justify-between items-center">
                          <div className="flex items-center gap-2"><div className="h-3 w-3 rounded-full bg-amber-500" /> <span className="text-sm font-medium">Late</span></div>
                          <span className="font-bold text-amber-500 dark:text-amber-400">{stats.late}</span>
                        </div>
                        <div className="pt-4 border-t border-border mt-4 flex justify-between items-center">
                          <span className="text-sm font-bold">Total Students</span>
                          <span className="font-black text-lg">{students.length}</span>
                        </div>
                      </CardContent>
                    </Card>

                    {/* Topics Checklist */}
                    {syllabusList.length > 0 && (
                      <Card className="shadow-lg border-purple-200 dark:border-purple-800 bg-gradient-to-br from-purple-50 to-pink-50 dark:from-purple-950 dark:to-pink-950">
                        <CardHeader className="pb-3">
                          <CardTitle className="text-sm font-bold flex items-center gap-2">
                            <Target className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                            Topics Checklist
                          </CardTitle>
                        </CardHeader>
                        <CardContent>
                          <div className="space-y-3 max-h-[300px] overflow-y-auto pr-2">
                            {syllabusList.map(topic => {
                              const isCompleted = topic.status === 'completed';
                              return (
                                <button
                                  key={topic.id}
                                  onClick={() => toggleTopicCompletion(topic)}
                                  className={cn(
                                    "w-full text-left flex items-start gap-3 p-3 rounded-xl border transition-all text-sm group",
                                    isCompleted
                                      ? "bg-purple-100 dark:bg-purple-900/40 border-purple-300 dark:border-purple-700"
                                      : "bg-white dark:bg-zinc-900 border-gray-200 dark:border-zinc-800 hover:border-purple-400"
                                  )}
                                >
                                  <div className={cn(
                                    "mt-0.5 flex-shrink-0 h-5 w-5 rounded-md flex items-center justify-center border transition-colors",
                                    isCompleted ? "bg-purple-500 border-purple-500 text-white" : "border-gray-300 dark:border-gray-600 bg-transparent"
                                  )}>
                                    {isCompleted && <Check className="h-3.5 w-3.5" />}
                                  </div>
                                  <span className={cn(
                                    "font-medium leading-tight",
                                    isCompleted ? "text-purple-900 dark:text-purple-100 line-through opacity-70" : "text-foreground"
                                  )}>
                                    {topic.topic_name}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </CardContent>
                      </Card>
                    )}
                  </div>

                  {/* Student Roster */}
                  <div className="lg:col-span-2 space-y-4">
                    {/* Bulk Actions Menu — only once this period's roster has loaded without error */}
                    {showRosterActions && (
                      <Card className="shadow-sm">
                        <CardContent className="p-3 flex flex-col sm:flex-row items-center justify-between gap-4">
                          <div className="flex gap-2 w-full sm:w-auto">
                            <Button
                              variant="outline"
                              onClick={() => handleMarkAll('present')}
                              className="flex-1 sm:flex-none border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-400 font-semibold shadow-sm"
                            >
                              <CheckCircle2 className="h-4 w-4 mr-2" /> Mark All Present
                            </Button>
                            <Button
                              variant="outline"
                              onClick={() => handleMarkAll('absent')}
                              className="flex-1 sm:flex-none border-red-200 bg-red-50 hover:bg-red-100 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-400 font-semibold shadow-sm"
                            >
                              <XCircle className="h-4 w-4 mr-2" /> Mark All Absent
                            </Button>
                          </div>
                          {canMark && (
                            <Button
                              onClick={handleSave}
                              disabled={saveDisabled}
                              className="hidden sm:inline-flex w-full sm:w-auto bg-gradient-to-r from-primary to-blue-600 hover:from-primary/90 hover:to-blue-600/90 shadow-lg font-bold"
                            >
                              {saving ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Save className="h-4 w-4 mr-2" />}
                              Save Register
                            </Button>
                          )}
                        </CardContent>
                      </Card>
                    )}

                    {loadingDetails ? (
                      <div className="flex items-center justify-center h-40 gap-3">
                        <Loader2 className="h-6 w-6 animate-spin text-primary" />
                        <p className="text-muted-foreground text-sm">Loading students...</p>
                      </div>
                    ) : error ? (
                      <div className="flex flex-col items-center justify-center p-8 text-center border-dashed border-2 rounded-xl">
                        <AlertCircle className="h-8 w-8 text-destructive mb-2" />
                        <p className="font-semibold">{error}</p>
                      </div>
                    ) : students.length === 0 ? (
                      <div className="flex flex-col items-center justify-center p-12 text-center border-dashed border-2 rounded-xl">
                        <GraduationCap className="h-12 w-12 text-muted-foreground/50 mb-4" />
                        <p className="font-semibold text-lg">No Students Found</p>
                        <p className="text-muted-foreground text-sm mt-1">There are no active students in this class.</p>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {students.map((student, index) => (
                          <div
                            key={student.id}
                            className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl border bg-white dark:bg-zinc-900 hover:border-primary/50 hover:shadow-md transition-all animate-scale-in"
                            style={{ animationDelay: `${index * 15}ms` }}
                          >
                            <div className="flex items-center gap-4">
                              <Avatar className="h-10 w-10 border-2 border-primary/10">
                                <AvatarFallback className="bg-gradient-to-br from-primary/20 to-blue-500/20 text-primary font-bold">
                                  {student.name.split(' ').map(n => n[0]).join('')}
                                </AvatarFallback>
                              </Avatar>
                              <div>
                                <p className="font-bold text-sm tracking-tight">{student.name}</p>
                                <p className="text-xs text-muted-foreground font-medium">Roll No. <span className="text-foreground">{student.roll_number}</span></p>
                              </div>
                            </div>

                            {canMark ? (
                              <div className="flex bg-muted/50 p-1.5 rounded-xl w-full sm:w-auto gap-1 border border-border/50 shadow-inner">
                                <button
                                  onClick={() => toggleAttendance(student.id, 'present')}
                                  className={cn("flex-1 sm:flex-none flex items-center justify-center gap-1.5 py-1.5 px-4 rounded-lg text-xs font-bold transition-all", attendance[student.id] === 'present' ? "bg-emerald-500 text-white shadow-md" : "hover:bg-muted-foreground/10 text-muted-foreground")}
                                >
                                  P
                                </button>
                                <button
                                  onClick={() => toggleAttendance(student.id, 'absent')}
                                  className={cn("flex-1 sm:flex-none flex items-center justify-center gap-1.5 py-1.5 px-4 rounded-lg text-xs font-bold transition-all", attendance[student.id] === 'absent' ? "bg-red-500 text-white shadow-md" : "hover:bg-muted-foreground/10 text-muted-foreground")}
                                >
                                  A
                                </button>
                                <button
                                  onClick={() => toggleAttendance(student.id, 'late')}
                                  className={cn("flex-1 sm:flex-none flex items-center justify-center gap-1.5 py-1.5 px-4 rounded-lg text-xs font-bold transition-all", attendance[student.id] === 'late' ? "bg-amber-500 text-white shadow-md" : "hover:bg-muted-foreground/10 text-muted-foreground")}
                                >
                                  L
                                </button>
                              </div>
                            ) : (
                              <div className={cn("px-4 py-1.5 rounded-full text-xs font-bold border", getStatusColor(attendance[student.id]))}>
                                {attendance[student.id] ? attendance[student.id]?.toUpperCase() : 'UNMARKED'}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Mobile: Save stays reachable at the bottom while scrolling a long roster */}
                    {showRosterActions && canMark && (
                      <div className="sm:hidden sticky bottom-0 z-20 -mx-1 px-1 pt-2 pb-3 bg-gradient-to-t from-background via-background to-background/80">
                        <Button
                          onClick={handleSave}
                          disabled={saveDisabled}
                          className="w-full h-11 bg-gradient-to-r from-primary to-blue-600 shadow-lg font-bold"
                        >
                          {saving ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Save className="h-4 w-4 mr-2" />}
                          Save Register ({markedCount}/{students.length})
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

/* ══════════════════════════════════════════════
   Main component — route to correct view by role
   ══════════════════════════════════════════════ */
export default function Attendance() {
  const { isRole } = useAuth();
  const isStudentOrParent = isRole('student', 'parent');

  if (isStudentOrParent) {
    return <StudentAttendanceView />;
  }

  return <AdminAttendanceView />;
}
