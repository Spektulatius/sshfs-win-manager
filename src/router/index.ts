import { createRouter, createWebHashHistory } from 'vue-router'

import HomeView from '../views/HomeView.vue'

const routes = [
  {
    path: '/',
    name: 'Home',
    component: HomeView
  }
]

const router = createRouter({
  // hash history: the app is loaded from a file:// URL in production
  history: createWebHashHistory(),
  routes
})

export default router
