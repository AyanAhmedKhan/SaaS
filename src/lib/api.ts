// Centralized API client with structured error handling
// Every API call is wrapped in try-catch for debugging

import type {
  AuthUser, Student, Teacher, Class, Subject, AcademicYear, Institute,
  AttendanceRecord, TimetableEntry, Notice, SyllabusEntry, Exam, ExamResult,
  Assignment, AssignmentSubmission, FeeStructure, FeePayment, TeacherRemark,
  GradingSystem, Notification, Pagination, SubscriptionPlan,
} from '@/types';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    message: string;
    code: string;
    requestId?: string;
    details?: unknown;
    stack?: string;
  };
  message?: string;
}

export const TOKEN_KEY = 'orbital_token';
export const REFRESH_TOKEN_KEY = 'orbital_refresh_token';

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private getToken(): string | null {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch (error) {
      console.error('[API] Failed to get token from storage:', error);
      return null;
    }
  }

  setToken(token: string): void {
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch (error) {
      console.error('[API] Failed to save token:', error);
    }
  }

  setRefreshToken(token: string): void {
    try {
      localStorage.setItem(REFRESH_TOKEN_KEY, token);
    } catch (error) {
      console.error('[API] Failed to save refresh token:', error);
    }
  }

  clearToken(): void {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(REFRESH_TOKEN_KEY);
    } catch (error) {
      console.error('[API] Failed to clear token:', error);
    }
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${endpoint}`;
    const token = this.getToken();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const response = await fetch(url, {
        ...options,
        headers,
      });

      const data: ApiResponse<T> = await response.json();

      if (!response.ok) {
        if (response.status === 401) {
          // Try refresh token before clearing
          const refreshed = await this.tryRefreshToken();
          if (refreshed) {
            // Retry original request with new token
            headers['Authorization'] = `Bearer ${this.getToken()}`;
            const retryResponse = await fetch(url, { ...options, headers });
            const retryData: ApiResponse<T> = await retryResponse.json();
            if (retryResponse.ok) return retryData;
            // The session is fine now; this request failed for its own reason (e.g. validation)
            if (retryResponse.status !== 401) {
              throw new ApiError(
                retryData.error?.message || `Request failed with status ${retryResponse.status}`,
                retryResponse.status,
                retryData.error
              );
            }
          }
          this.clearToken();
          // Tell the app the session is gone so it shows the login page instead of empty screens
          if (token && typeof window !== 'undefined') window.dispatchEvent(new Event('auth:session-expired'));
        }

        const errorMessage =
          data.error?.message || `Request failed with status ${response.status}`;
        console.error(
          `[API] ${options.method || 'GET'} ${endpoint} → ${response.status}: ${errorMessage}`
        );
        throw new ApiError(errorMessage, response.status, data.error);
      }

      return data;
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      const message =
        error instanceof Error ? error.message : 'An unexpected error occurred';
      console.error(`[API] Network error on ${endpoint}:`, message);
      throw new ApiError(
        "Can't reach the server. Check your internet; if the site was idle it can take up to a minute to wake up, so please try again.",
        0,
        { code: 'NETWORK_ERROR', message }
      );
    }
  }

  private refreshPromise: Promise<boolean> | null = null;

  private async tryRefreshToken(): Promise<boolean> {
    // Deduplicate concurrent refresh attempts
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async () => {
      try {
        const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
        if (!refreshToken) return false;
        const response = await fetch(`${this.baseUrl}/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        if (!response.ok) return false;
        const data = await response.json();
        if (data.data?.token) {
          this.setToken(data.data.token);
          if (data.data.refreshToken) {
            this.setRefreshToken(data.data.refreshToken);
          }
          return true;
        }
        return false;
      } catch {
        return false;
      }
    })();

    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  async get<T>(endpoint: string, params?: Record<string, string>): Promise<ApiResponse<T>> {
    let url = endpoint;
    if (params) {
      const searchParams = new URLSearchParams(
        Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
      );
      if (searchParams.toString()) {
        url += `?${searchParams.toString()}`;
      }
    }
    return this.request<T>(url, { method: 'GET' });
  }

  async post<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async put<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async delete<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'DELETE',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

// Custom error class for API errors
export class ApiError extends Error {
  status: number;
  errorData: unknown;

  constructor(message: string, status: number, errorData?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errorData = errorData;
  }
}

// Singleton API client
export const api = new ApiClient(API_BASE);

// ═══════════════════════════════════════════
// AUTH API
// ═══════════════════════════════════════════

export async function loginApi(email: string, password: string, instituteCode?: string) {
  try {
    const response = await api.post<{
      user: AuthUser;
      token: string;
      refreshToken: string;
    }>('/auth/login', { email, password, institute_code: instituteCode });

    if (response.data?.token) {
      api.setToken(response.data.token);
      if (response.data.refreshToken) {
        api.setRefreshToken(response.data.refreshToken);
      }
    }
    return response;
  } catch (error) {
    console.error('[API] Login failed:', error);
    throw error;
  }
}

export async function registerApi(data: {
  name: string;
  email: string;
  password: string;
  role: string;
  institute_name?: string;
  institute_code?: string;
}) {
  try {
    const response = await api.post<{
      user: AuthUser;
      token: string;
      refreshToken: string;
    }>('/auth/register', data);

    if (response.data?.token) {
      api.setToken(response.data.token);
      if (response.data.refreshToken) {
        api.setRefreshToken(response.data.refreshToken);
      }
    }
    return response;
  } catch (error) {
    console.error('[API] Registration failed:', error);
    throw error;
  }
}

export async function getMeApi() {
  try {
    return await api.get<{ user: AuthUser }>('/auth/me');
  } catch (error) {
    console.error('[API] Get profile failed:', error);
    throw error;
  }
}

export async function logoutApi() {
  try {
    await api.post('/auth/logout');
    api.clearToken();
  } catch (error) {
    api.clearToken();
    console.error('[API] Logout failed:', error);
  }
}

export async function changePasswordApi(currentPassword: string, newPassword: string) {
  return api.post('/auth/change-password', { currentPassword, newPassword });
}

export async function forgotPasswordApi(email: string, instituteCode?: string) {
  return api.post('/auth/forgot-password', { email, institute_code: instituteCode });
}

export async function resetPasswordApi(token: string, newPassword: string) {
  return api.post('/auth/reset-password', { token, newPassword });
}

export async function getNotificationPreferences() {
  return api.get('/auth/notification-preferences');
}

export async function updateNotificationPreferences(data: {
  email_notifications?: boolean;
  whatsapp_notifications?: boolean;
  phone?: string;
}) {
  return api.put('/auth/notification-preferences', data);
}

// ═══════════════════════════════════════════
// DASHBOARD API
// ═══════════════════════════════════════════

export async function getDashboardStats() {
  return api.get<{
    stats: {
      totalStudents: number;
      totalTeachers: number;
      totalParents: number;
      averageAttendance: number;
      pendingFees: number;
      upcomingEvents: number;
    };
    attendanceData: { month: string; attendance: number }[];
    performanceData: { subject: string; score: number }[];
    classOverview: { id: string; name: string; section: string; student_count: number; class_teacher_name: string | null }[];
    recentStudents: { id: string; name: string; class_name?: string; section?: string; roll_number?: string; attendance?: number }[];
    recentNotices: Notice[];
  }>('/dashboard/stats');
}

export async function getTeacherDashboard() {
  return api.get('/dashboard/teacher');
}

export async function getStudentDashboard() {
  return api.get('/dashboard/student');
}

export async function getParentDashboard() {
  return api.get('/dashboard/parent');
}

export async function getSuperAdminDashboard() {
  return api.get('/dashboard/super-admin');
}

// ═══════════════════════════════════════════
// STUDENTS API
// ═══════════════════════════════════════════

export async function getStudents(params?: Record<string, string>) {
  return api.get<{
    students: Student[];
    pagination: Pagination;
  }>('/students', params);
}

export async function getStudent(id: string) {
  return api.get<{ student: Student }>(`/students/${id}`);
}

export async function getMyStudentProfile() {
  return api.get('/students/me/profile');
}

export interface StudentCredentials {
  /** Whose login this is (defaults to student) */
  role?: 'student' | 'parent' | 'faculty';
  name: string;
  login_id: string | null;
  password: string | null;
  created?: boolean;
  phone?: string | null;
  parent_phone?: string | null;
  parent_login?: { login_id: string; password: string | null; existing: boolean } | null;
  roll_number?: string;
  note?: string | null;
}

export async function createStudent(data: Partial<Student> & { create_login?: boolean; password?: string }) {
  return api.post<{ student: Student; credentials: StudentCredentials | null }>('/students', data);
}

/** Create the student's (or, with target 'parent', the parent's) login, or set a new generated password. */
export async function createStudentLogin(id: string, target: 'student' | 'parent' = 'student') {
  return api.post<{ credentials: StudentCredentials }>(`/students/${id}/login`, { target });
}

/** Create the teacher's login, or set a new generated password. */
export async function createTeacherLogin(id: string) {
  return api.post<{ credentials: StudentCredentials }>(`/teachers/${id}/login`, {});
}

export async function updateStudent(id: string, data: Partial<Student>) {
  return api.put<{ student: Student }>(`/students/${id}`, data);
}

/** Needs the signed-in admin's own password. */
export async function deleteStudent(id: string, password: string) {
  return api.delete(`/students/${id}`, { password });
}

export interface ParentUser {
  id: string;
  name: string;
  email: string;
  phone?: string;
  linked_children?: number;
}

export async function getParentUsers(params?: { search?: string; institute_id?: string }) {
  return api.get<{ parents: ParentUser[] }>('/students/parents', params as Record<string, string>);
}

export async function linkParent(studentId: string, parentUserId: string, instituteId?: string) {
  return api.put<{ student: Student }>(`/students/${studentId}/link-parent`, {
    parent_user_id: parentUserId,
    ...(instituteId && { institute_id: instituteId }),
  });
}

export async function unlinkParent(studentId: string, instituteId?: string) {
  const params = instituteId ? `?institute_id=${instituteId}` : '';
  return api.delete(`/students/${studentId}/link-parent${params}`);
}

// ═══════════════════════════════════════════
// TEACHERS API
// ═══════════════════════════════════════════

export async function getTeachers(params?: Record<string, string>) {
  return api.get<{ teachers: Teacher[] }>('/teachers', params);
}

export async function getTeacher(id: string) {
  return api.get<{ teacher: Teacher }>(`/teachers/${id}`);
}

export async function createTeacher(data: Partial<Teacher>) {
  return api.post<{ teacher: Teacher }>('/teachers', data);
}

export async function updateTeacher(id: string, data: Partial<Teacher>) {
  return api.put<{ teacher: Teacher }>(`/teachers/${id}`, data);
}

/** Needs the signed-in admin's own password. */
export async function deleteTeacher(id: string, password: string) {
  return api.delete(`/teachers/${id}`, { password });
}

export async function assignTeacher(teacherId: string, assignments: { class_id: string; subject_id: string }[]) {
  return api.post(`/teachers/${teacherId}/assign`, { assignments });
}

// ═══════════════════════════════════════════
// CLASSES API
// ═══════════════════════════════════════════

export async function getClasses(params?: Record<string, string>) {
  return api.get<{ classes: Class[] }>('/classes', params);
}

export async function createClass(data: Partial<Class>) {
  return api.post<{ class: Class }>('/classes', data);
}

export async function updateClass(id: string, data: Partial<Class>) {
  return api.put<{ class: Class }>(`/classes/${id}`, data);
}

export async function deleteClass(id: string) {
  return api.delete(`/classes/${id}`);
}

// ═══════════════════════════════════════════
// SUBJECTS API
// ═══════════════════════════════════════════

export async function getSubjects(params?: Record<string, string>) {
  return api.get<{ subjects: Subject[] }>('/subjects', params);
}

export async function getSubjectsByClass(classId: string) {
  return api.get<{ subjects: Subject[] }>(`/subjects/by-class/${classId}`);
}

export async function createSubject(data: Partial<Subject>) {
  return api.post<{ subject: Subject }>('/subjects', data);
}

export async function updateSubject(id: string, data: Partial<Subject>) {
  return api.put<{ subject: Subject }>(`/subjects/${id}`, data);
}

/** Needs the signed-in admin's own password. */
export async function deleteSubject(id: string, password: string) {
  return api.delete(`/subjects/${id}`, { password });
}

// ═══════════════════════════════════════════
// ATTENDANCE API
// ═══════════════════════════════════════════

export async function getAttendance(params?: Record<string, string>) {
  return api.get<{ records: AttendanceRecord[]; pagination: Pagination }>('/attendance', params);
}

export async function getAttendanceSummary(params?: Record<string, string>) {
  return api.get<{ summary: unknown }>('/attendance/summary', params);
}

export async function getAttendanceMonthly(params?: Record<string, string>) {
  return api.get<{ records: { date: string; status: string; student_id: string; student_name?: string }[] }>('/attendance/monthly', params);
}

export async function getAttendanceSubjectWise(params?: { student_id: string; institute_id?: string }) {
  return api.get<{ subjectWise: { subject_name: string; subject_id: string; total_classes: string; present: string; absent: string; percentage: string }[] }>('/attendance/subject-wise', params);
}

export async function markAttendance(data: {
  records: { student_id: string; status: string; remarks?: string }[];
  class_id: string;
  date: string;
  subject_id?: string;
}) {
  return api.post('/attendance', data);
}

// ═══════════════════════════════════════════
// TIMETABLE API
// ═══════════════════════════════════════════

export async function getTimetable(params?: Record<string, string>) {
  return api.get<{ timetable: TimetableEntry[] }>('/timetable', params);
}

export async function createTimetableEntry(data: Partial<TimetableEntry>) {
  return api.post<{ entry: TimetableEntry }>('/timetable', data);
}

export async function bulkUpsertTimetable(class_id: string, academic_year_id: string, entries: Partial<TimetableEntry>[]) {
  return api.post('/timetable/bulk', { class_id, academic_year_id, entries });
}

export async function updateTimetableEntry(id: string, data: Partial<TimetableEntry>) {
  return api.put<{ entry: TimetableEntry }>(`/timetable/${id}`, data);
}

export async function deleteTimetableEntry(id: string) {
  return api.delete(`/timetable/${id}`);
}

// ═══════════════════════════════════════════
// NOTICES API
// ═══════════════════════════════════════════

export async function getNotices(params?: Record<string, string>) {
  return api.get<{ notices: Notice[]; pagination: Pagination }>('/notices', params);
}

export async function getNotice(id: string) {
  return api.get<{ notice: Notice }>(`/notices/${id}`);
}

export async function createNotice(data: Partial<Notice>) {
  return api.post<{ notice: Notice }>('/notices', data);
}

export async function updateNotice(id: string, data: Partial<Notice>) {
  return api.put<{ notice: Notice }>(`/notices/${id}`, data);
}

export async function deleteNotice(id: string) {
  return api.delete(`/notices/${id}`);
}

// ═══════════════════════════════════════════
// SYLLABUS API
// ═══════════════════════════════════════════

export async function getSyllabus(params?: Record<string, string>) {
  return api.get<{ syllabus: SyllabusEntry[] }>('/syllabus', params);
}

export async function getSyllabusSummary(params?: Record<string, string>) {
  return api.get<{ summary: unknown[] }>('/syllabus/summary', params);
}

export async function createSyllabusEntry(data: Partial<SyllabusEntry>) {
  return api.post<{ entry: SyllabusEntry }>('/syllabus', data);
}

export async function updateSyllabusEntry(id: string, data: Partial<SyllabusEntry>) {
  return api.put<{ entry: SyllabusEntry }>(`/syllabus/${id}`, data);
}

export async function deleteSyllabusEntry(id: string) {
  return api.delete(`/syllabus/${id}`);
}

// ═══════════════════════════════════════════
// EXAMS API
// ═══════════════════════════════════════════

export async function getExams(params?: Record<string, string>) {
  return api.get<{ exams: Exam[]; pagination: Pagination }>('/exams', params);
}

export async function getExam(id: string) {
  return api.get<{ exam: Exam; results: ExamResult[] }>(`/exams/${id}`);
}

export async function createExam(data: Partial<Exam>) {
  return api.post<{ exam: Exam }>('/exams', data);
}

export async function updateExam(id: string, data: Partial<Exam>) {
  return api.put<{ exam: Exam }>(`/exams/${id}`, data);
}

export async function deleteExam(id: string) {
  return api.delete(`/exams/${id}`);
}

export async function enterExamResults(examId: string, results: { student_id: string; marks_obtained: number; is_absent?: boolean }[]) {
  return api.post(`/exams/${examId}/results`, { results });
}

export async function getExamRankList(examId: string) {
  return api.get<{ rankList: ExamResult[] }>(`/exams/${examId}/rank-list`);
}

export async function getExamClassStudents(examId: string) {
  return api.get<{ students: { student_id: string; student_name: string; roll_number: string }[] }>(`/exams/${examId}/class-students`);
}

export interface ExamMetrics {
  totalStudents: number; absent: number; present: number;
  passed: number; failed: number; passPercentage: number;
  avg: number; median: number; stdDev: number; highest: number; lowest: number;
  gradeDist: Record<string, number>;
  scoreBands: { label: string; count: number }[];
  rankList: {
    student_id: string; student_name: string; roll_number: string;
    marks_obtained: number; grade: string; rank: number; percentile: number; percentage: number;
  }[];
}

export async function getExamMetrics(examId: string) {
  return api.get<ExamMetrics>(`/exams/${examId}/metrics`);
}

// ═══════════════════════════════════════════
// ASSIGNMENTS API
// ═══════════════════════════════════════════

export async function getAssignments(params?: Record<string, string>) {
  return api.get<{ assignments: Assignment[]; pagination: Pagination }>('/assignments', params);
}

export async function getAssignment(id: string) {
  return api.get<{ assignment: Assignment; submissions: AssignmentSubmission[] }>(`/assignments/${id}`);
}

export async function getAssignmentDetails(id: string) {
  return api.get<{ assignment: Assignment; submissions: AssignmentSubmission[] }>(`/assignments/${id}`);
}

export async function createAssignment(data: Partial<Assignment>) {
  return api.post<{ assignment: Assignment }>('/assignments', data);
}

export async function updateAssignment(id: string, data: Partial<Assignment>) {
  return api.put<{ assignment: Assignment }>(`/assignments/${id}`, data);
}

export async function deleteAssignment(id: string) {
  return api.delete(`/assignments/${id}`);
}

export async function submitAssignment(assignmentId: string, data: { submission_text?: string; file_url?: string }) {
  return api.post(`/assignments/${assignmentId}/submit`, data);
}

export async function gradeSubmission(assignmentId: string, submissionId: string, data: { marks_obtained: number; teacher_remarks?: string }) {
  return api.put(`/assignments/${assignmentId}/submissions/${submissionId}/grade`, data);
}

// ═══════════════════════════════════════════
// FEES API
// ═══════════════════════════════════════════

export async function getFeeStructures(params?: Record<string, string>) {
  return api.get<{ structures: FeeStructure[] }>('/fees/structures', params);
}

export async function createFeeStructure(data: Partial<FeeStructure>) {
  return api.post<{ structure: FeeStructure }>('/fees/structures', data);
}

export async function updateFeeStructure(id: string, data: Partial<FeeStructure>) {
  return api.put<{ structure: FeeStructure }>(`/fees/structures/${id}`, data);
}

/** A ledger row: the payment plus student / class / fee details and the running balance of that fee. */
export interface FeeLedgerPayment extends FeePayment {
  roll_number?: string;
  class_id?: string | null;
  section?: string | null;
  fee_name?: string;
  fee_type?: string;
  frequency?: FeeStructure['frequency'];
  total_fee_amount?: number;
  recorded_by_name?: string | null;
  /** Amount of this fee due so far for the student (recurring fees count the periods started). */
  fee_amount_due?: number;
  /** Whole-year amount of this fee (the most that can be paid). */
  fee_year_total?: number;
  /** Everything the student has paid towards this fee, this payment included. */
  fee_total_paid?: number;
  created_at?: string;
}

/** One fee that applies to a student, with what is due so far and what was paid. */
export interface StudentFeeBreakdown extends FeeStructure {
  amount_due: number;
  year_total: number;
  total_paid: number;
  pending_amount: number;
  max_payable: number;
}

export interface StudentFeeSummary {
  totalDue: number;
  totalPaid: number;
  totalFee: number;
  yearTotal: number;
}

export interface FeeDefaulter {
  id: string;
  name: string;
  roll_number: string;
  phone?: string | null;
  parent_name?: string | null;
  parent_phone?: string | null;
  class_name?: string | null;
  section?: string | null;
  total_fee: number;
  total_paid: number;
  pending_amount: number;
}

export interface FeeSummaryReportRow {
  fee_structure_id: string;
  fee_name: string;
  fee_type: string;
  frequency: string;
  class_id: string | null;
  class_name: string;
  section: string | null;
  total_students: number | string;
  fee_amount: number;
  total_due: number;
  total_collected: number;
  total_pending: number;
}

/** Body for recording / editing a payment. Status and receipt number (if blank) are set by the server. */
export interface FeePaymentInput {
  student_id?: string;
  fee_structure_id?: string;
  paid_amount: number;
  payment_method?: FeePayment['payment_method'];
  receipt_number?: string;
  remarks?: string;
  paid_date?: string;
  institute_id?: string;
}

const withQuery = (path: string, params?: Record<string, string>) => {
  const qs = params
    ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')).toString()
    : '';
  return qs ? `${path}?${qs}` : path;
};

export async function deleteFeeStructure(id: string, params?: Record<string, string>) {
  return api.delete(withQuery(`/fees/structures/${id}`, params));
}

export async function getFeePayments(params?: Record<string, string>) {
  return api.get<{ payments: FeeLedgerPayment[]; pagination: Pagination }>('/fees/payments', params);
}

export async function recordFeePayment(data: FeePaymentInput) {
  return api.post<{ payment: FeePayment }>('/fees/payments', data);
}

export async function updateFeePayment(id: string, data: FeePaymentInput) {
  return api.put<{ payment: FeePayment }>(`/fees/payments/${id}`, data);
}

export async function deleteFeePayment(id: string, params?: Record<string, string>) {
  return api.delete(withQuery(`/fees/payments/${id}`, params));
}

export async function getStudentFees(studentId: string, params?: Record<string, string>) {
  return api.get<{ student: Student; feeBreakdown: StudentFeeBreakdown[]; payments: FeeLedgerPayment[]; summary: StudentFeeSummary }>(`/fees/student/${studentId}`, params);
}

export async function getFeeDefaulters(params?: Record<string, string>) {
  return api.get<{ defaulters: FeeDefaulter[] }>('/fees/defaulters', params);
}

// ═══════════════════════════════════════════
// ACCOUNTS LOGINS API (institute admin manages accountant users)
// ═══════════════════════════════════════════

export interface AccountantUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  is_active: boolean;
  last_login: string | null;
  created_at: string;
}

export async function getAccountants() {
  return api.get<{ accountants: AccountantUser[] }>('/accountants');
}

export async function createAccountant(data: { name: string; email: string; phone?: string; password: string }) {
  return api.post<{ accountant: AccountantUser }>('/accountants', data);
}

export async function updateAccountant(id: string, data: { name?: string; phone?: string; is_active?: boolean }) {
  return api.put<{ accountant: AccountantUser }>(`/accountants/${id}`, data);
}

export async function resetAccountantPassword(id: string, password: string) {
  return api.post(`/accountants/${id}/reset-password`, { password });
}

// ═══════════════════════════════════════════
// REMARKS API
// ═══════════════════════════════════════════

export async function getRemarks(params?: Record<string, string>) {
  return api.get<{ remarks: TeacherRemark[] }>('/remarks', params);
}

export async function createRemark(data: Partial<TeacherRemark>) {
  return api.post<{ remark: TeacherRemark }>('/remarks', data);
}

export async function updateRemark(id: string, data: Partial<TeacherRemark>) {
  return api.put<{ remark: TeacherRemark }>(`/remarks/${id}`, data);
}

export async function deleteRemark(id: string) {
  return api.delete(`/remarks/${id}`);
}

// ═══════════════════════════════════════════
// NOTIFICATIONS API
// ═══════════════════════════════════════════

export async function getNotifications(params?: Record<string, string>) {
  return api.get<{ notifications: Notification[]; unread_count: number; pagination: Pagination }>('/notifications', params);
}

export async function markNotificationRead(id: string) {
  return api.put(`/notifications/${id}/read`);
}

export async function markAllNotificationsRead() {
  return api.put('/notifications/read-all');
}

export async function deleteNotification(id: string) {
  return api.delete(`/notifications/${id}`);
}

// ═══════════════════════════════════════════
// GRADING API
// ═══════════════════════════════════════════

export async function getGradingSystems() {
  return api.get<{ gradingSystems: GradingSystem[] }>('/grading');
}

export async function createGradingSystem(data: Partial<GradingSystem>) {
  return api.post<{ gradingSystem: GradingSystem }>('/grading', data);
}

export async function bulkUpsertGrading(grades: Partial<GradingSystem>[]) {
  return api.post('/grading/bulk', { grades });
}

export async function updateGradingSystem(id: string, data: Partial<GradingSystem>) {
  return api.put<{ gradingSystem: GradingSystem }>(`/grading/${id}`, data);
}

export async function deleteGradingSystem(id: string) {
  return api.delete(`/grading/${id}`);
}

// ═══════════════════════════════════════════
// REPORTS API
// ═══════════════════════════════════════════

export async function getExamResults(params?: Record<string, string>) {
  return api.get<{ results: unknown[] }>('/reports/exam-results', params);
}

export async function getPerformanceTrend(params?: Record<string, string>) {
  return api.get<{ performanceTrend: unknown[] }>('/reports/performance-trend', params);
}

export async function getClassSummary(params?: Record<string, string>) {
  return api.get<{ summary: unknown[] }>('/reports/class-summary', params);
}

export async function getReportCard(studentId: string) {
  return api.get<{ student: Student; examResults: unknown[]; attendance: { total: string; present: string; percentage: string }; remarks: TeacherRemark[] }>(`/reports/report-card/${studentId}`);
}

export async function getFeeSummary(params?: Record<string, string>) {
  return api.get<{ feeSummary: FeeSummaryReportRow[] }>('/reports/fee-summary', params);
}


// ═══════════════════════════════════════════
// INSTITUTES API (super admin)
// ═══════════════════════════════════════════

export async function getInstitutes(params?: Record<string, string>) {
  return api.get<{ institutes: Institute[]; pagination: Pagination }>('/institutes', params);
}

export async function getInstitute(id: string) {
  return api.get<{ institute: Institute }>(`/institutes/${id}`);
}

export async function createInstitute(data: Partial<Institute>) {
  return api.post<{ institute: Institute }>('/institutes', data);
}

export async function updateInstitute(id: string, data: Partial<Institute>) {
  return api.put<{ institute: Institute }>(`/institutes/${id}`, data);
}

export async function setInstituteAdminPassword(instituteId: string, adminId: string, newPassword: string) {
  return api.put(`/institutes/${instituteId}/admins/${adminId}/password`, { newPassword });
}

// ═══════════════════════════════════════════
// SUBSCRIPTION PLANS API
// ═══════════════════════════════════════════

export async function getPlans(includeInactive = false) {
  return api.get<{ plans: SubscriptionPlan[] }>('/plans', includeInactive ? { include_inactive: 'true' } : undefined);
}

export async function getPlan(id: string) {
  return api.get<{ plan: SubscriptionPlan }>(`/plans/${id}`);
}

export async function createPlan(data: Partial<SubscriptionPlan>) {
  return api.post<{ plan: SubscriptionPlan }>('/plans', data);
}

export async function updatePlan(id: string, data: Partial<SubscriptionPlan>) {
  return api.put<{ plan: SubscriptionPlan }>(`/plans/${id}`, data);
}

export async function deletePlan(id: string) {
  return api.delete(`/plans/${id}`);
}

// ═══════════════════════════════════════════
// HOLIDAYS API
// ═══════════════════════════════════════════

export interface Holiday {
  id: string;
  institute_id: string;
  date: string;
  name: string;
  description?: string;
  holiday_type: 'general' | 'national' | 'religious' | 'exam' | 'custom';
  created_by?: string;
  created_by_name?: string;
  created_at?: string;
}

export async function getHolidays(params?: Record<string, string>) {
  return api.get<{ holidays: Holiday[] }>('/holidays', params);
}

export async function createHoliday(data: { date: string; name: string; description?: string; holiday_type?: string }) {
  return api.post<{ holiday: Holiday }>('/holidays', data);
}

export async function updateHoliday(id: string, data: Partial<{ date: string; name: string; description: string; holiday_type: string }>) {
  return api.put<{ holiday: Holiday }>(`/holidays/${id}`, data);
}

export async function deleteHoliday(id: string) {
  return api.delete(`/holidays/${id}`);
}

// ═══════════════════════════════════════════
// ACADEMIC YEARS API
// ═══════════════════════════════════════════

export async function getAcademicYears(params?: Record<string, string>) {
  return api.get<{ academicYears: AcademicYear[] }>('/academic-years', params);
}

export async function getCurrentAcademicYear() {
  return api.get<{ academicYear: AcademicYear }>('/academic-years/current');
}

export async function createAcademicYear(data: Partial<AcademicYear>) {
  return api.post<{ academicYear: AcademicYear }>('/academic-years', data);
}

export async function updateAcademicYear(id: string, data: Partial<AcademicYear>) {
  return api.put<{ academicYear: AcademicYear }>(`/academic-years/${id}`, data);
}

export async function archiveAcademicYear(id: string) {
  return api.post(`/academic-years/${id}/archive`);
}

export async function bulkPromoteStudents(id: string, data: { to_academic_year_id: string; promotions: { student_id: string; to_class_id?: string; promotion_type: string }[] }) {
  return api.post(`/academic-years/${id}/promote`, data);
}

export interface BulkCredentialRow {
  name: string; roll_number: string; login_id: string | null; password: string | null; note: string | null;
  phone: string | null; parent_phone: string | null; parent_login_id: string | null; parent_password: string | null;
}

export async function bulkCreateStudents(data: { students: Record<string, unknown>[]; create_logins?: boolean }) {
  return api.post<{ message: string; errors: { row: number; error: string }[]; credentials: BulkCredentialRow[] }>('/students/bulk', data);
}

// TIMETABLE API
export async function getTimetableClasses() {
  return api.get<{ classes: { id: string, name: string, section: string }[] }>('/timetable/classes');
}

export async function bulkSaveTimetable(classId: string, entries: Partial<TimetableEntry>[]) {
  return api.post<{ message: string }>('/timetable/bulk', { class_id: classId, entries });
}

// ─── AI / Gemini API ──────────────────────────────────────────────────────────

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string;
}

export async function aiChat(messages: AiMessage[]) {
  return api.post<{ reply: string }>('/ai/chat', { messages });
}

export async function getAiInsights() {
  return api.post<{ insights: string; metrics: Record<string, unknown>; top_absentees: unknown[] }>('/ai/insights', {});
}

export async function analyzeStudent(studentId: string) {
  return api.post<{
    student: Record<string, string>;
    attendance: Record<string, string | number>;
    assignments: Record<string, number>;
    exam_breakdown: { subject: string; avg_pct: number }[];
    analysis: string;
  }>(`/ai/analyze-student/${studentId}`, {});
}

export async function generateStudentRemark(data: {
  student_name: string;
  class_name?: string;
  attendance_rate?: number;
  avg_score?: number;
  subjects_struggling?: string[];
  behavior_notes?: string;
}) {
  return api.post<{ remark: string }>('/ai/generate-remark', data);
}
