import React from 'react';

interface BrandLogoProps {
  size?: number;
  className?: string;
}

export const BrandLogo: React.FC<BrandLogoProps> = ({ size = 24, className = '' }) => (
  <img
    src="/logo.png"
    alt="SCADA Studio Logo"
    width={size}
    height={size}
    draggable={false}
    style={{ width: size, height: size }}
    className={`shrink-0 rounded-md object-contain select-none ${className}`}
  />
);
