/* ============================================
   API COMMUNICATION LAYER
   ============================================ */

class APIClient {
  constructor() {
    this.baseURL = CONFIG.API_BASE_URL;
    this.token = localStorage.getItem(CONFIG.STORAGE_KEYS.TOKEN);
     this.inFlightRequests = new Map();
    this.cachePrefix = 'nextralis_api_cache:';
    this.cacheTtlMs = 60 * 1000;
    this.cacheGeneration = 0;
  }

  getCacheUserId() {
    try {
      const user = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEYS.USER) || 'null');
      const userId = user?.id || user?._id || user?.userId;
      return userId ? String(userId) : null;
    } catch (error) {
      console.warn('[api] unable to read user id for response cache', error);
      return null;
    }
  }

  getCacheKey(endpoint, userId = this.getCacheUserId()) {
    if (!userId) return null;
    const [path, queryString = ''] = endpoint.split('?');
    const hasListLimit = new URLSearchParams(queryString).has('limit');
    const cacheable = path === CONFIG.ENDPOINTS.GET_USER_STATS ||
      ((path === CONFIG.ENDPOINTS.GET_RESUME_HISTORY ||
        path === CONFIG.ENDPOINTS.GET_INTERVIEW_HISTORY) && hasListLimit);
    if (!cacheable) return null;
    // User id scopes this 60-second cache; authentication tokens are never stored.
    return `${this.cachePrefix}${encodeURIComponent(userId)}:${endpoint}`;
  }

  readCache(key) {
    if (!key) return null;
    try {
      const cached = JSON.parse(sessionStorage.getItem(key) || 'null');
      return cached && typeof cached.timestamp === 'number' && 'data' in cached
        ? cached
        : null;
    } catch (error) {
      console.warn('[api] unable to read response cache', error);
      return null;
    }
  }

  writeCache(key, data, generation, userId) {
    if (!key || generation !== this.cacheGeneration || userId !== this.getCacheUserId()) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({ timestamp: Date.now(), data }));
    } catch (error) {
      console.warn('[api] unable to write response cache', error);
    }
  }

  clearCache() {
    this.cacheGeneration += 1;
    try {
      const keys = [];
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (key && key.startsWith(this.cachePrefix)) keys.push(key);
      }
      keys.forEach((key) => sessionStorage.removeItem(key));
    } catch (error) {
      console.warn('[api] unable to clear response cache', error);
    }
  }

  async fetchGet(endpoint, url, options, cacheKey, userId, generation) {
    const requestKey = `${userId || 'uncached'}:${url}`;
    if (this.inFlightRequests.has(requestKey)) {
      return this.inFlightRequests.get(requestKey);
    }

    const request = (async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: this.getHeaders(),
          cache: 'no-store',
          ...options,
        });
        const data = await this.handleResponse(response);
        if (!data?.error && data?.success !== false) {
          this.writeCache(cacheKey, data, generation, userId);
        }
        return data;
      } catch (error) {
        return this.handleError(error);
      }
    })();

    this.inFlightRequests.set(requestKey, request);
    try {
      return await request;
    } finally {
      if (this.inFlightRequests.get(requestKey) === request) {
        this.inFlightRequests.delete(requestKey);
      }
    }
  }

  revalidateGet(endpoint, url, options, cachedData, cacheKey, userId, generation) {
    const requestKey = `${userId || 'uncached'}:${url}`;
    if (this.inFlightRequests.has(requestKey)) return;

    const request = (async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: this.getHeaders(),
          cache: 'no-store',
          ...options,
        });
        const data = await this.handleResponse(response);
        if (
          data?.error ||
          data?.success === false ||
          generation !== this.cacheGeneration ||
          userId !== this.getCacheUserId()
        ) return;

        this.writeCache(cacheKey, data, generation, userId);
        if (JSON.stringify(data) !== JSON.stringify(cachedData) && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('nextralis:api-cache-update', {
            detail: { endpoint, data },
          }));
        }
      } catch (error) {
        this.handleError(error);
      }
    })();

    this.inFlightRequests.set(requestKey, request);
    request.finally(() => {
      if (this.inFlightRequests.get(requestKey) === request) {
        this.inFlightRequests.delete(requestKey);
      }
    });
  }

  /**
   * Set authentication token
   */
  setToken(token) {
    this.token = token;
    try {
      if (token) {
        localStorage.setItem(CONFIG.STORAGE_KEYS.TOKEN, token);
      } else {
        localStorage.removeItem(CONFIG.STORAGE_KEYS.TOKEN);
      }
    } catch (e) {
      console.error('[api] setToken error saving token to localStorage', e);
    }
  }

  /**
   * Get authentication token
   */
  getToken() {
    if (!this.token) {
      try {
        this.token = localStorage.getItem(CONFIG.STORAGE_KEYS.TOKEN);
      } catch (e) {
        console.error('[api] getToken error reading localStorage', e);
        this.token = null;
      }
    }
    return this.token;
  }

  /**
   * Build full URL
   */
  buildURL(endpoint) {
    return `${this.baseURL}${endpoint}`;
  }

  /**
   * Get default headers
   */
  getHeaders() {
    const headers = {
      'Content-Type': 'application/json',
    };

    const token = this.getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    return headers;
  }

  /**
   * Handle API errors
   */
  handleError(error) {
    console.error('API Error:', error);
    const responseData = error.response?.data || {};

    if (error.response?.status === 401) {
      // Token expired or unauthorized
      this.setToken(null);
      this.clearCache();
      localStorage.removeItem(CONFIG.STORAGE_KEYS.USER);
      localStorage.removeItem(CONFIG.STORAGE_KEYS.LAST_ACTIVITY);
      localStorage.removeItem(CONFIG.STORAGE_KEYS.INTERVIEW_SESSION);
      localStorage.removeItem(CONFIG.STORAGE_KEYS.RESUME_DATA);
      if (typeof window !== 'undefined' && window.sessionManager) {
        window.sessionManager.handleUnauthorized();
      }
      if (!window.location.pathname.endsWith('login.html')) {
        window.location.href = 'login.html';
      }
      return { error: 'Session expired. Please login again.', code: responseData.code || 'UNAUTHORIZED' };
    }

    if (responseData.message) {
      return {
        error: responseData.message,
        code: responseData.code || 'API_ERROR',
        feature: responseData.feature,
        limit: responseData.limit,
        remaining: responseData.remaining,
        resourceId: responseData.resourceId,
        pendingOrder: responseData.pendingOrder,
      };
    }

    if (error.message) {
      return { error: error.message, code: error.response ? 'API_ERROR' : 'NETWORK_ERROR' };
    }

    return { error: 'An error occurred. Please try again.', code: 'NETWORK_ERROR' };
  }

  /**
   * Generic GET request
   */
  async get(endpoint, options = {}) {
     const url = this.buildURL(endpoint);
    const userId = this.getCacheUserId();
    const cacheKey = this.getCacheKey(endpoint, userId);
    const generation = this.cacheGeneration;
    const cached = this.readCache(cacheKey);

    if (cached) {
      if (Date.now() - cached.timestamp <= this.cacheTtlMs) return cached.data;
      this.revalidateGet(endpoint, url, options, cached.data, cacheKey, userId, generation);
      return cached.data;
    }

    return this.fetchGet(endpoint, url, options, cacheKey, userId, generation);
  }

  /**
   * Generic POST request
   */
  async post(endpoint, data = {}, options = {}) {
    try {
      const url = this.buildURL(endpoint);
      const { headers = {}, ...fetchOptions } = options;
      const response = await fetch(url, {
        method: 'POST',
        headers: { ...this.getHeaders(), ...headers },
        body: JSON.stringify(data),
        ...fetchOptions,
      });

      const result = await this.handleResponse(response);
      if (response.ok && endpoint !== CONFIG.ENDPOINTS.RECORD_ACTIVITY) this.clearCache();
      return result;
    } catch (error) {
      return this.handleError(error);
    }
  }

  /**
   * Generic PUT request
   */
  async put(endpoint, data = {}, options = {}) {
    try {
      const url = this.buildURL(endpoint);
      const response = await fetch(url, {
        method: 'PUT',
        headers: this.getHeaders(),
        body: JSON.stringify(data),
        ...options,
      });

      const result = await this.handleResponse(response);
      if (response.ok) this.clearCache();
      return result;
    } catch (error) {
      return this.handleError(error);
    }
  }

  /**
   * Generic DELETE request
   */
  async delete(endpoint, options = {}) {
    try {
      const url = this.buildURL(endpoint);
      const response = await fetch(url, {
        method: 'DELETE',
        headers: this.getHeaders(),
        ...options,
      });

      const result = await this.handleResponse(response);
      if (response.ok) this.clearCache();
      return result;
    } catch (error) {
      return this.handleError(error);
    }
  }

  /**
   * Upload file (FormData)
   */
  async uploadFile(endpoint, file, options = {}) {
    try {
      const url = this.buildURL(endpoint);
      const formData = new FormData();
      const {
        fieldName = 'file',
        metadata = {},
        idempotencyKey,
        headers: additionalHeaders = {},
        ...fetchOptions
      } = options;
      formData.append(fieldName, file);

      Object.entries(metadata).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') {
          formData.append(key, String(value));
        }
      });

      const headers = { Authorization: `Bearer ${this.getToken()}` };

      Object.assign(headers, additionalHeaders);
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: formData,
        ...fetchOptions,
      });

      const result = await this.handleResponse(response);
      if (response.ok) this.clearCache();
      return result;
    } catch (error) {
      return this.handleError(error);
    }
  }

  /**
   * Handle API response
   */
  async handleResponse(response) {
    const contentType = response.headers.get('content-type');
    let data;

    if (contentType?.includes('application/json')) {
      data = await response.json();
    } else {
      data = await response.text();
    }

    if (!response.ok) {
      const error = new Error(data?.message || 'API request failed');
      error.response = { status: response.status, data };
      throw error;
    }

    return data;
  }

  /* ============================================
     AUTHENTICATION ENDPOINTS
     ============================================ */

  async login(email, password) {
    return this.post(CONFIG.ENDPOINTS.LOGIN, { email, password });
  }

  async register(name, email, password) {
    return this.post(CONFIG.ENDPOINTS.REGISTER, { name, email, password });
  }

  async logout() {
    const response = await this.post(CONFIG.ENDPOINTS.LOGOUT);
    this.setToken(null);
    this.clearCache();
     return response;
  }

  async recordActivity() {
    return this.post(CONFIG.ENDPOINTS.RECORD_ACTIVITY);
  }

  async verifyToken() {
    return this.get(CONFIG.ENDPOINTS.VERIFY_TOKEN);
  }

  async refreshToken() {
    return this.post(CONFIG.ENDPOINTS.REFRESH_TOKEN);
  }

  /* ============================================
     USER PROFILE ENDPOINTS
     ============================================ */

  async getProfile() {
    return this.get(CONFIG.ENDPOINTS.GET_PROFILE);
  }

  async updateProfile(data) {
    return this.put(CONFIG.ENDPOINTS.UPDATE_PROFILE, data);
  }

  async getUserStats() {
    return this.get(CONFIG.ENDPOINTS.GET_USER_STATS);
  }

  async getPlanCatalogue() {
    return this.get(CONFIG.ENDPOINTS.GET_PLANS);
  }

  async getSubscription() {
    return this.get(CONFIG.ENDPOINTS.GET_SUBSCRIPTION);
  }

  async createPaymentOrder(planId, billingDuration, billingDetails) {
    return this.post(CONFIG.ENDPOINTS.CREATE_PAYMENT_ORDER, { planId, billingDuration, billingDetails });
  }

  async verifyPayment(paymentData) {
    return this.post(CONFIG.ENDPOINTS.VERIFY_PAYMENT, paymentData);
  }

  async getPaymentStatus(orderId) {
    return this.get(CONFIG.ENDPOINTS.GET_PAYMENT_STATUS.replace(':orderId', encodeURIComponent(orderId)));
  }

  async submitContactQuery(data) {
    return this.post(CONFIG.ENDPOINTS.SUBMIT_CONTACT_QUERY, data);
  }

  /* ============================================
     RESUME ENDPOINTS
     ============================================ */

  async uploadResume(file, metadata = {}, idempotencyKey) {
    return this.uploadFile(CONFIG.ENDPOINTS.UPLOAD_RESUME, file, {
      fieldName: 'resume',
      metadata,
      idempotencyKey,
    });
  }

  // analyzeResume removed — upload returns analysis directly from server

  async getResumeHistory(params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = `${CONFIG.ENDPOINTS.GET_RESUME_HISTORY}${query ? `?${query}` : ''}`;
    return this.get(endpoint);
  }

  async getResumeAnalysis(resumeId) {
    return this.get(CONFIG.ENDPOINTS.GET_RESUME.replace(':id', resumeId));
  }

  async deleteResume(resumeId) {
    return this.delete(CONFIG.ENDPOINTS.DELETE_RESUME.replace(':id', resumeId));
  }

  /* ============================================
     INTERVIEW ENDPOINTS
     ============================================ */

  async startInterview(jobRole, experienceLevel, interviewType, difficulty) {
    return this.post(CONFIG.ENDPOINTS.START_INTERVIEW, {
      jobRole,
      experienceLevel,
      interviewType,
      difficulty,
    });
  }

  async submitAnswer(interviewId, questionId, answer, audioData = null) {
    return this.post(CONFIG.ENDPOINTS.SUBMIT_ANSWER, {
      interviewId,
      questionId,
      answer,
      audioData,
    });
  }

  async endInterview(interviewId) {
    return this.post(CONFIG.ENDPOINTS.END_INTERVIEW, { interviewId });
  }

  async getInterviewHistory(params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = `${CONFIG.ENDPOINTS.GET_INTERVIEW_HISTORY}${query ? `?${query}` : ''}`;
    return this.get(endpoint);
  }

  async deleteInterview(interviewId) {
    return this.delete(CONFIG.ENDPOINTS.DELETE_INTERVIEW.replace(':id', interviewId));
  }

  async getInterviewResult(interviewId) {
    return this.get(CONFIG.ENDPOINTS.GET_INTERVIEW_RESULT.replace(':id', interviewId));
  }
  // Note: AI-specific helper endpoints removed — interview flow uses /start and /answer routes.
}

// Create global API client instance
const api = new APIClient();

// Export for use in modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { APIClient, api };
}
