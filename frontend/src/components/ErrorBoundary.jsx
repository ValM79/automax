import React from 'react';

// Safety net: if any page crashes while it is drawing, show a plain "something went wrong" screen with a button
// instead of leaving a white page. (Apple rejected iPhone build 129 for a crash that left My Ads blank.)
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failedAt: null };
  }

  static getDerivedStateFromError() {
    return { failedAt: typeof window !== 'undefined' ? window.location.pathname : '' };
  }

  componentDidCatch(error, info) {
    console.error('Page crashed:', error, info?.componentStack);
  }

  render() {
    if (this.state.failedAt === null) return this.props.children;
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-6">
        <div className="max-w-sm text-center">
          <h1 className="text-xl font-bold text-foreground mb-2">Something went wrong</h1>
          <p className="text-sm text-muted-foreground mb-6">This page could not load. Please try again, or go back to the home page.</p>
          <div className="flex gap-3 justify-center">
            <button type="button" onClick={() => window.location.reload()} className="bg-primary text-primary-foreground text-sm font-semibold px-5 py-2.5 rounded-lg">Try again</button>
            <a href="/" className="border border-border text-foreground text-sm font-semibold px-5 py-2.5 rounded-lg">Home</a>
          </div>
        </div>
      </div>
    );
  }
}
