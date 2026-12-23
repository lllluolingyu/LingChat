Pod::Spec.new do |s|
  s.name           = 'LingChatMotion'
  s.version        = '1.0.0'
  s.summary        = 'Native page transitions for the LingChat iOS client'
  s.license        = { :type => 'LicenseRef-MITNC-1.0', :file => '../../../LICENSE' }
  s.author         = 'LingChat contributors'
  s.homepage       = 'https://github.com/lllluolingyu/LingChat'
  s.source         = { :git => 'https://github.com/lllluolingyu/LingChat.git' }
  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'
  s.static_framework = true
  s.source_files   = '*.swift'
  s.dependency 'ExpoModulesCore'
end
