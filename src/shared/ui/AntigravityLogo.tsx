type AntigravityLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Antigravity. */
const AntigravityLogo = ({ className = 'w-5 h-5' }: AntigravityLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="Antigravity"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M12 3.2 4.4 19.8c-.4.9.5 1.8 1.4 1.3l6.2-3.4 6.2 3.4c.9.5 1.8-.4 1.4-1.3L12 3.2Z"
      className="stroke-current"
      strokeWidth="1.9"
      strokeLinejoin="round"
    />
    <path
      d="M8.7 13.8a6.2 6.2 0 0 1 6.6 0"
      className="stroke-primary"
      strokeWidth="1.9"
      strokeLinecap="round"
    />
  </svg>
);

export default AntigravityLogo;
